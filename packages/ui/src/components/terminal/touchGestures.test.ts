import { expect, mock, test } from 'bun:test';
import type { Terminal } from '@xterm/xterm';
import { holdWaitsFrom, pass } from '@/test-kit/clock';

mock.module('@/lib/platform', () => ({ getClientPlatform: () => 'web' }));
const { attachTouchGestures } = await import('./touchGestures');

/** Four rows of ten cells, 10 by 20 pixels each, two rows down the scrollback. */
const setup = () => {
  const did: string[] = [];
  const lines = ['', '', 'ls  src', 'a.ts b.ts', '', ''];
  const terminal = {
    cols: 10,
    rows: 4,
    buffer: { active: { viewportY: 2, getLine: (row: number) => ({ getCell: (column: number) => ({ getChars: () => lines[row]?.[column] ?? '' }) }) } },
    select: (column: number, row: number, length: number) => did.push(`select ${row}:${column}+${length}`),
    scrollLines: (count: number) => did.push(`scroll ${count}`),
    focus: () => did.push('focus'),
  };
  const container = Object.assign(new EventTarget(), {
    querySelector: () => ({ getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 80 }) }),
    setPointerCapture: () => {},
    hasAttribute: () => false,
  });
  container.addEventListener('contextmenu', () => did.push('menu'));
  attachTouchGestures(container as unknown as HTMLElement, terminal as unknown as Terminal);
  const touch = (type: string, clientX: number, clientY: number) =>
    container.dispatchEvent(Object.assign(new Event(type), { pointerType: 'touch', pointerId: 1, clientX, clientY }));
  return { did, touch, container };
};

test.each<[string, Array<[string, number, number] | 'hold'>, string[]]>([
  ['a tap focuses', [['pointerdown', 15, 5], ['pointerup', 15, 5]], ['focus']],
  ['a drag scrolls', [['pointerdown', 50, 70], ['pointermove', 50, 65], ['pointermove', 50, 25], ['pointerup', 50, 25]], ['scroll 2']],
  ['holding selects the word and offers to copy it', [['pointerdown', 55, 5], 'hold', ['pointerup', 55, 5]], ['select 2:4+3', 'menu']],
  ['a drag extends it to later rows', [['pointerdown', 55, 5], 'hold', ['pointermove', 65, 25], ['pointerup', 65, 25]], ['select 2:4+3', 'select 2:4+13', 'menu']],
  ['and back to earlier text', [['pointerdown', 55, 5], 'hold', ['pointermove', 5, 5], ['pointerup', 5, 5]], ['select 2:4+3', 'select 2:0+7', 'menu']],
  ['a blank cell is selected alone', [['pointerdown', 35, 5], 'hold', ['pointercancel', 35, 5]], ['select 2:3+1']],
])('%s', async (_name, steps, expected) => {
  const { did, touch } = setup();
  holdWaitsFrom(200);
  for (const step of steps) {
    if (step === 'hold') await pass(400);
    else touch(...step);
  }
  expect(did).toEqual(expected);
});

test.each([['a tap', 0, false], ['holding', 400, true]] as const)('after %s, is the mouse press a browser sends next held back?', async (_name, held, isHeldBack) => {
  const { touch, container } = setup();
  holdWaitsFrom(200);
  touch('pointerdown', 55, 5);
  await pass(held);
  touch('pointerup', 55, 5);
  expect(container.dispatchEvent(new Event('touchend', { cancelable: true }))).toBe(!isHeldBack);
});
