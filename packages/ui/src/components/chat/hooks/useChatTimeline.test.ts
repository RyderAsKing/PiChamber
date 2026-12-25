import { act, mountHook, setGlobal } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import { describe, expect, test } from 'bun:test';

import { useUIStore } from '@/stores/useUIStore';
import type { ChatMessageEntry } from '../lib/turns/types';
import { useChatTimeline } from './useChatTimeline';

const frames: Array<() => void> = [];
setGlobal('requestAnimationFrame', (run: () => void) => frames.push(run));
setGlobal('cancelAnimationFrame', () => {});

const TURNS = ['u1', 'u2', 'u3', 'u4'];
/** Four turns of 500 px, read through a view of 600 px, with 40 px of space under the last. */
const openChat = async (isPinned = false) => {
  const box = { top: 0 };
  const container = Object.defineProperties(document.createElement('div'), {
    scrollHeight: { value: 2040 }, clientHeight: { value: 600 }, scrollTop: { get: () => box.top },
  }) as HTMLDivElement;
  TURNS.forEach((id, index) => {
    const turn = document.createElement('section');
    turn.setAttribute('data-turn-id', id);
    turn.getBoundingClientRect = () => ({ top: index * 500 - box.top }) as DOMRect;
    container.append(turn);
  });
  document.body.append(container);
  const jumps: Array<[string, ScrollBehavior | undefined]> = [];
  let releases = 0;
  const list = { scrollToTurn: (id: string, behavior?: ScrollBehavior) => { jumps.push([id, behavior]); return TURNS.includes(id); } };
  const hook = await mountHook((props: { isPinned: boolean }) => useChatTimeline({
    messages: TURNS.map((id) => ({ info: { id, sessionID: 's1', role: 'user' }, parts: [] }) as ChatMessageEntry),
    container, release: () => { releases += 1; }, listRef: { current: list }, ...props,
  }), { isPinned });
  return {
    hook,
    jumps,
    releases: () => releases,
    read: () => hook.current.activeTurnId,
    scrollTo: (top: number) => act(async () => { box.top = top; container.dispatchEvent(new Event('scroll')); frames.splice(0).forEach((run) => run()); }),
    press: (key: string, detail: object = {}, target: Element = container) =>
      act(async () => { target.dispatchEvent(Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key, ...detail })); }),
    container,
  };
};

describe('the prompt being read', () => {
  test.each([
    ['at the top', 0, 'u1'],
    ['before the next one reaches the line', 399, 'u1'],
    ['once it does', 400, 'u2'],
    ['in the middle', 1100, 'u3'],
    ['at the end, though the last one starts below the line', 1395, 'u4'],
  ])('%s', async (_where, top, turnId) => {
    const chat = await openChat();
    await chat.scrollTo(top);
    expect(chat.read()).toBe(turnId);
  });

  test('is the newest while the chat follows its end', async () => {
    const chat = await openChat(true);
    await chat.scrollTo(0);
    expect(chat.read()).toBe('u4');
    await chat.hook.rerender({ isPinned: false });
    expect(chat.read()).toBe('u1');
  });
});

describe('going to a prompt', () => {
  test('lets go of the end and marks it, whatever is passed on the way', async () => {
    const chat = await openChat();
    await act(async () => { expect(chat.hook.current.scrollToTurn('u1', 'smooth')).toBe(true); });
    expect([chat.jumps, chat.releases(), chat.read()]).toEqual([[['u1', 'smooth']], 1, 'u1']);
    await chat.scrollTo(1100);
    expect(chat.read()).toBe('u1');
    await chat.scrollTo(0);
    await chat.scrollTo(1100);
    expect(chat.read()).toBe('u3');
  });

  test('that never arrives is given up', async () => {
    const chat = await openChat();
    await act(async () => { chat.hook.current.scrollToTurn('u1'); });
    await act(() => pass(3_000));
    await chat.scrollTo(1100);
    expect(chat.read()).toBe('u3');
  });

  test('that is not in the chat changes nothing', async () => {
    const chat = await openChat();
    await chat.scrollTo(1100);
    await act(async () => { expect(chat.hook.current.scrollToTurn('gone')).toBe(false); });
    expect([chat.releases(), chat.read()]).toEqual([0, 'u3']);
  });

  test('works with the arrow keys, one at a time and no further than the ends', async () => {
    const chat = await openChat(true);
    await chat.press('ArrowUp');
    expect(chat.jumps.at(-1)?.[0]).toBe('u3');
    await chat.hook.rerender({ isPinned: false });
    await chat.press('ArrowUp');
    await chat.press('ArrowUp');
    await chat.press('ArrowUp');
    expect(chat.jumps.map(([id]) => id)).toEqual(['u3', 'u2', 'u1', 'u1']);
    await chat.press('ArrowDown');
    expect(chat.read()).toBe('u2');
  });

  test('is left alone by keys meant for something else', async () => {
    const chat = await openChat();
    const button = document.createElement('button');
    chat.container.append(button);
    await chat.press('ArrowUp', { ctrlKey: true });
    await chat.press('ArrowUp', { isComposing: true });
    await chat.press('PageUp');
    await chat.press('ArrowUp', {}, button);
    useUIStore.setState({ isCommandPaletteOpen: true });
    await chat.press('ArrowUp');
    useUIStore.setState({ isCommandPaletteOpen: false });
    expect(chat.jumps).toEqual([]);
  });
});
