import { act, mountHook, setGlobal, settle } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import { describe, expect, test } from 'bun:test';

import { useChatAutoFollow } from './useChatAutoFollow';

let resized = () => {};
setGlobal('ResizeObserver', class {
  constructor(run: () => void) { resized = run; }
  observe() {}
  disconnect() {}
});

type Props = { messageCount: number; latestTailEntryId?: string; isWorking: boolean; isMobile: boolean };
/** A session opened at its end, in a scroller with a size: 600 px of a 2,000 px chat. */
const openSession = async (options: Partial<Props> = {}) => {
  const box = { height: 2000, width: 900, view: 600, top: 0 };
  const end = () => Math.max(0, box.height - box.view);
  const scroller = Object.defineProperties(document.createElement('div'), {
    scrollHeight: { get: () => Math.max(box.height, box.view) },
    clientHeight: { get: () => box.view },
    clientWidth: { get: () => box.width },
    scrollTop: { get: () => box.top, set: (top: number) => { box.top = Math.min(Math.max(0, top), end()); } },
    scrollTo: { value: ({ top }: { top: number }) => { scroller.scrollTop = top; } },
  }) as HTMLDivElement;
  document.body.append(scroller);
  const hook = await mountHook((props: Props) => {
    const follow = useChatAutoFollow({ isActive: true, sessionKey: 's1', ...props });
    follow.scrollRef.current = scroller;
    return follow;
  }, { messageCount: 2, isWorking: false, isMobile: false, ...options } as Props);
  const chat = {
    hook,
    scroller,
    top: () => box.top,
    fromEnd: () => end() - box.top,
    scrollTo: (top: number) => act(async () => { scroller.scrollTop = top; scroller.dispatchEvent(new Event('scroll')); }),
    /** The rows or the view change size and the browser says so; the position stays, unless the chat got too short for it. */
    resize: (change: Partial<typeof box>) => act(async () => {
      const from = box.top;
      Object.assign(box, change);
      box.top = Math.min(from, end());
      if (box.top !== from) scroller.dispatchEvent(new Event('scroll'));
      resized();
    }),
    gesture: (type: string, detail: object) => act(async () => { scroller.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), detail)); }),
  };
  await chat.resize({});
  return chat;
};
const settled = () => pass(10_000);

describe('a reader at the end stays there', () => {
  test.each([
    ['rows that finish drawing right after opening', {}, async (chat) => { await chat.resize({ height: 2600 }); }],
    ['formatting that a busy machine finishes seconds later', {}, async (chat) => { await pass(3000); await chat.resize({ height: 2600 }); }],
    ['rows above that push it away while they are drawn', {}, async (chat) => { await chat.resize({ height: 2600 }); await chat.scrollTo(1700); }],
    ['a reply being written', { isWorking: true }, async (chat) => { await settled(); await chat.resize({ height: 2600 }); }],
    ['the last rows just after the turn', { isWorking: true }, async (chat) => {
      await settled(); await chat.hook.rerender({ isWorking: false }); await chat.resize({ height: 2600 });
    }],
    ['a row added while idle', {}, async (chat) => {
      await settled(); await chat.resize({ height: 2600 }); await chat.hook.rerender({ messageCount: 3 });
    }],
    ['a newest row replaced in a full list', {}, async (chat) => {
      await settled(); await chat.resize({ height: 2600 }); await chat.hook.rerender({ latestTailEntryId: 'notice-1' });
    }],
    ['a side panel that opens and wraps every row anew', {}, async (chat) => {
      await settled(); await chat.resize({ width: 500, height: 2600 }); await chat.resize({ height: 3000 });
    }],
  ] as Array<[string, { isWorking?: boolean }, (chat: Awaited<ReturnType<typeof openSession>>) => Promise<void>]>)('through %s', async (_what, options, happen) => {
    const chat = await openSession(options);
    expect(chat.fromEnd()).toBe(0);
    await happen(chat);
    expect(chat.fromEnd()).toBe(0);
    expect(chat.hook.current).toMatchObject({ isPinned: true, showScrollButton: false });
  });
});

describe('a reader who scrolled up stays there', () => {
  test.each([
    ['a longer reply', (chat) => chat.resize({ height: 2600 })],
    ['a new row', (chat) => chat.hook.rerender({ messageCount: 3, latestTailEntryId: 'notice-1' })],
    ['a side panel', (chat) => chat.resize({ width: 500, height: 2600 })],
    ['a row that says it changed', (chat) => act(async () => chat.hook.current.contentChanged())],
  ] as Array<[string, (chat: Awaited<ReturnType<typeof openSession>>) => Promise<unknown>]>)('through %s', async (_what, happen) => {
    const chat = await openSession({ isWorking: true });
    await settled();
    await chat.scrollTo(300);
    expect(chat.hook.current).toMatchObject({ isPinned: false, showScrollButton: true });
    await happen(chat);
    await settled();
    expect(chat.hook.current.isPinned).toBe(false);
    await chat.resize({ height: 3000 });
    expect(chat.fromEnd()).toBe(3000 - 600 - 300);
  });

  test('until they scroll back, press the button or send', async () => {
    const chat = await openSession({ isWorking: true });
    await settled();
    for (const back of [
      () => chat.scrollTo(1400),
      () => act(async () => chat.hook.current.goToEnd()),
    ]) {
      await chat.scrollTo(300);
      expect(chat.hook.current.isPinned).toBe(false);
      await back();
      expect(chat.fromEnd()).toBe(0);
      expect(chat.hook.current).toMatchObject({ isPinned: true });
    }
    // The rows it comes past get their real height, which moves the chat.
    await chat.resize({ height: 2600 });
    await chat.scrollTo(1700);
    expect(chat.fromEnd()).toBe(0);
    expect(chat.hook.current).toMatchObject({ isPinned: true });
  });
});

describe('when a turn ends and its activity closes above the answer', () => {
  /** An answer 700 px into the chat, under 300 px of activity. */
  const withAnswer = async (scrolledTo?: number) => {
    const chat = await openSession({ isWorking: true });
    await settled();
    let place = 700;
    const box = (top: number, height: number) => ({ top, height, bottom: top + height }) as DOMRect;
    const answer = document.createElement('div');
    answer.dataset.messageId = 'a1';
    answer.getBoundingClientRect = () => box(place - chat.top(), 1200);
    const activity = document.createElement('div');
    activity.id = 'activity';
    activity.getBoundingClientRect = () => box(place - 300 - chat.top(), 300);
    chat.scroller.append(activity, answer);
    chat.scroller.getBoundingClientRect = () => box(0, 600);
    if (scrolledTo !== undefined) await chat.scrollTo(scrolledTo);
    const close = async (steps = [120.4, 119.8, 59.8]) => {
      const mayClose = chat.hook.current.closeAbove('activity', 'a1');
      if (!mayClose) return false;
      for (const step of steps) {
        place -= step;
        await chat.resize({ height: 2000 - (700 - place) });
        // Real time: the place is kept on every frame.
        await settle(20);
      }
      return true;
    };
    return { chat, close, seenAt: () => answer.getBoundingClientRect().top };
  };

  test('a reader at the end stays there', async () => {
    const { chat, close } = await withAnswer();
    expect(await close()).toBe(true);
    expect(chat.fromEnd()).toBe(0);
  });

  test.each([
    ['in the middle', 900, undefined],
    ['in the middle, with reduced motion', 900, [300]],
    ['just above the end', 1330, undefined],
    ['just above the end, with reduced motion', 1330, [300]],
  ])('a reader in the answer, %s, keeps seeing it at the same place', async (_where, scrolledTo, steps) => {
    const { chat, close, seenAt } = await withAnswer(scrolledTo);
    const before = seenAt();
    expect(await close(steps)).toBe(true);
    expect(Math.abs(seenAt() - before)).toBeLessThan(1);
    expect(chat.hook.current.isPinned).toBe(false);
    // Scrolling on is still theirs.
    await chat.scrollTo(700);
    await settled();
    expect(chat.top()).toBe(700);
  });

  test.each([
    ['still in the activity', 50],
    ['who sees the answer, but too near the top of the chat to keep it in place', 200],
  ])('a reader %s keeps the activity', async (_who, scrolledTo) => {
    const { close } = await withAnswer(scrolledTo);
    expect(await close()).toBe(false);
  });
});

test.each([
  ['wheel', { deltaY: -5 }, false],
  ['wheel', { deltaY: 5 }, true],
  ['keydown', { key: 'PageUp' }, false],
  ['keydown', { key: 'PageUp', ctrlKey: true }, true],
  ['keydown', { key: 'PageDown' }, true],
])('%s %p while a reply is written keeps following: %p', async (type, detail, follows) => {
  const chat = await openSession({ isWorking: true });
  await chat.gesture(type, detail);
  await chat.resize({ height: 2600 });
  expect(chat.hook.current.isPinned).toBe(follows);
  expect(chat.fromEnd()).toBe(follows ? 0 : 600);
});

test.each([['pointerdown', {}], ['keydown', { key: 'Enter' }]])('a row opened at the end with %s stays where it is', async (type, detail) => {
  const chat = await openSession();
  await pass(1000);
  await chat.gesture(type, detail);
  await chat.resize({ height: 2600 });
  expect(chat.fromEnd()).toBe(600);
});

test('a finger pulling the chat down stops the follow; a small slip does not', async () => {
  const chat = await openSession({ isWorking: true, isMobile: true });
  const finger = (type: string, clientY: number) => chat.gesture(type, { touches: { item: () => ({ clientY }) } });
  await finger('touchstart', 100);
  await finger('touchmove', 101);
  expect(chat.hook.current.isPinned).toBe(true);
  await finger('touchmove', 110);
  expect(chat.hook.current.isPinned).toBe(false);
});

test('the phone keyboard moves the chat once, when it has settled', async () => {
  const chat = await openSession({ isMobile: true });
  await settled();
  await act(async () => { window.dispatchEvent(Object.assign(new Event('oc:keyboard-anim'), { detail: { durationMs: 250 } })); });
  await chat.resize({ view: 300 });
  expect(chat.fromEnd()).toBe(300);
  await act(async () => { window.dispatchEvent(new Event('oc:keyboard-settled')); });
  expect(chat.fromEnd()).toBe(0);
});

test('a chat that fits is always at its end, also after it was scrolled up', async () => {
  const chat = await openSession();
  await chat.scrollTo(300);
  await chat.resize({ height: 400 });
  expect(chat.hook.current).toMatchObject({ isPinned: true, showScrollButton: false });
});
