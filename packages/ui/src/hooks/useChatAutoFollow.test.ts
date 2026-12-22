import { act, mountHook, setGlobal } from '@/test-kit/page';
import { holdWaitsFrom, pass, pendingWaits } from '@/test-kit/clock';
import { describe, expect, test } from 'bun:test';

import { useChatAutoFollow } from './useChatAutoFollow';

holdWaitsFrom(100);

let resized = () => {};
setGlobal('ResizeObserver', class {
  constructor(run: () => void) { resized = run; }
  observe() {}
  disconnect() {}
});

type Props = { sessionMessageCount: number; latestTailEntryId?: string; sessionIsWorking: boolean; isMobile: boolean };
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
    const follow = useChatAutoFollow({ currentSessionId: 's1', currentSessionKey: 's1-key', ...props });
    follow.scrollRef.current = scroller;
    return follow;
  }, { sessionMessageCount: 2, sessionIsWorking: false, isMobile: false, ...options } as Props);
  const chat = {
    hook,
    fromEnd: () => end() - box.top,
    scrollTo: (top: number) => act(async () => { scroller.scrollTop = top; scroller.dispatchEvent(new Event('scroll')); }),
    /** The rows or the view change size and the browser says so; the position stays. */
    resize: (change: Partial<typeof box>) => act(async () => { Object.assign(box, change); box.top = Math.min(box.top, end()); resized(); }),
    gesture: (type: string, detail: object) => act(async () => { scroller.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), detail)); }),
  };
  await act(async () => { await hook.current.restoreSnapshot(); });
  await chat.resize({});
  return chat;
};
const settled = () => pass(10_000);

describe('a reader at the end stays there', () => {
  test.each([
    ['rows that finish drawing right after opening', {}, async (chat) => { await chat.resize({ height: 2600 }); }],
    ['a reply being written', { sessionIsWorking: true }, async (chat) => { await settled(); await chat.resize({ height: 2600 }); }],
    ['the last rows just after the turn', { sessionIsWorking: true }, async (chat) => {
      await settled(); await chat.hook.rerender({ sessionIsWorking: false }); await chat.resize({ height: 2600 });
    }],
    ['a row added while idle', {}, async (chat) => {
      await settled(); await chat.resize({ height: 2600 }); await chat.hook.rerender({ sessionMessageCount: 3 });
    }],
    ['a newest row replaced in a full list', {}, async (chat) => {
      await settled(); await chat.resize({ height: 2600 }); await chat.hook.rerender({ latestTailEntryId: 'notice-1' });
    }],
    ['a side panel that opens and wraps every row anew', {}, async (chat) => {
      await settled(); await chat.resize({ width: 500, height: 2600 }); await chat.resize({ height: 3000 });
    }],
  ] as Array<[string, { sessionIsWorking?: boolean }, (chat: Awaited<ReturnType<typeof openSession>>) => Promise<void>]>)('through %s', async (_what, options, happen) => {
    const chat = await openSession(options);
    expect(chat.fromEnd()).toBe(0);
    await happen(chat);
    expect(chat.fromEnd()).toBe(0);
    expect(chat.hook.current).toMatchObject({ isPinned: true, showScrollButton: false, isOverflowing: true });
  });
});

describe('a reader who scrolled up stays there', () => {
  test.each([
    ['a longer reply', (chat) => chat.resize({ height: 2600 })],
    ['a new row', (chat) => chat.hook.rerender({ sessionMessageCount: 3, latestTailEntryId: 'notice-1' })],
    ['a side panel', (chat) => chat.resize({ width: 500, height: 2600 })],
    ['a row that says it changed', (chat) => act(async () => chat.hook.current.notifyContentChange())],
  ] as Array<[string, (chat: Awaited<ReturnType<typeof openSession>>) => Promise<unknown>]>)('through %s', async (_what, happen) => {
    const chat = await openSession({ sessionIsWorking: true });
    await chat.scrollTo(300);
    expect(chat.hook.current).toMatchObject({ isPinned: false, showScrollButton: true });
    await happen(chat);
    await settled();
    expect(chat.hook.current.isPinned).toBe(false);
    await chat.resize({ height: 3000 });
    expect(chat.fromEnd()).toBe(3000 - 600 - 300);
  });

  test('until they scroll back, press the button, or send', async () => {
    const chat = await openSession({ sessionIsWorking: true });
    for (const back of [
      () => chat.scrollTo(1400),
      () => act(async () => chat.hook.current.goToBottom('smooth')),
      () => act(async () => chat.hook.current.scrollToBottomOnSend()),
    ]) {
      await chat.scrollTo(300);
      expect(chat.hook.current.isPinned).toBe(false);
      await back();
      expect(chat.fromEnd()).toBe(0);
      expect(chat.hook.current).toMatchObject({ isPinned: true, isFollowingProgrammatically: true });
    }
  });
});

test.each([
  ['wheel', { deltaY: -5 }, false],
  ['wheel', { deltaY: 5 }, true],
  ['keydown', { key: 'PageUp' }, false],
  ['keydown', { key: 'PageUp', ctrlKey: true }, true],
  ['keydown', { key: 'PageDown' }, true],
])('%s %p while a reply is written keeps following: %p', async (type, detail, follows) => {
  const chat = await openSession({ sessionIsWorking: true });
  await chat.gesture(type, detail);
  await chat.resize({ height: 2600 });
  expect(chat.hook.current.isPinned).toBe(follows);
  expect(chat.fromEnd()).toBe(follows ? 0 : 600);
});

test('a finger pulling the chat down stops the follow; a small slip does not', async () => {
  const chat = await openSession({ sessionIsWorking: true, isMobile: true });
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
  expect(chat.hook.current).toMatchObject({ isPinned: true, isOverflowing: false, showScrollButton: false });
});

test('leaving the chat leaves no wait behind', async () => {
  const chat = await openSession();
  expect(pendingWaits()).toBeGreaterThan(0);
  await chat.hook.unmount();
  expect(pendingWaits()).toBe(0);
});
