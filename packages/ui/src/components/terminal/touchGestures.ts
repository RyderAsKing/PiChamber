import type { Terminal } from '@xterm/xterm';
import { getClientPlatform } from '@/lib/platform';

const HOLD_MS = 350;
const MOVE_PX = 8;

/** Raises or hides the keyboard on Android, where moving focus alone does not. */
export const setSoftKeyboard = (visible: boolean) => {
  if (getClientPlatform() !== 'android') return;
  void import('@capacitor/keyboard')
    .then(({ Keyboard }) => (visible ? Keyboard.show() : Keyboard.hide()))
    .catch(() => undefined);
};

/** The first and last position of the word at one position, or that position itself between words. */
const wordAt = (terminal: Terminal, position: number): [number, number] => {
  const row = Math.floor(position / terminal.cols) * terminal.cols;
  const line = terminal.buffer.active.getLine(row / terminal.cols);
  const isWord = (column: number) => Boolean(line?.getCell(column)?.getChars().trim());
  let from = position - row;
  let to = from;
  if (isWord(from)) {
    while (from > 0 && isWord(from - 1)) from -= 1;
    while (to < terminal.cols - 1 && isWord(to + 1)) to += 1;
  }
  return [row + from, row + to];
};

/**
 * Touch in a terminal: a tap focuses it, a drag scrolls, and holding selects
 * a word that a drag then extends. The menu that copies it opens when the
 * finger lifts.
 */
export function attachTouchGestures(container: HTMLElement, terminal: Terminal): () => void {
  let touch: { id: number; x: number; y: number; scrolledTo: number } | null = null;
  let isScrolling = false;
  let word: [number, number] | null = null;
  let hold: ReturnType<typeof setTimeout> | undefined;

  const screen = () => container.querySelector('.xterm-screen')!.getBoundingClientRect();
  /** The cell under the finger, counted from the first cell of the scrollback. */
  const positionAt = (x: number, y: number) => {
    const bounds = screen();
    const cell = (offset: number, size: number, count: number) =>
      Math.max(0, Math.min(count - 1, Math.floor((offset / size) * count)));
    return (terminal.buffer.active.viewportY + cell(y - bounds.top, bounds.height, terminal.rows)) * terminal.cols
      + cell(x - bounds.left, bounds.width, terminal.cols);
  };
  const selectTo = (position: number) => {
    if (!word) return;
    const from = Math.min(word[0], position);
    const to = Math.max(word[1], position);
    terminal.select(from % terminal.cols, Math.floor(from / terminal.cols), to - from + 1);
  };

  const down = (event: PointerEvent) => {
    if (event.pointerType !== 'touch' || touch) return;
    const { pointerId: id, clientX: x, clientY: y } = event;
    touch = { id, x, y, scrolledTo: y };
    isScrolling = false;
    word = null;
    container.setPointerCapture(id);
    hold = setTimeout(() => {
      const position = positionAt(x, y);
      word = wordAt(terminal, position);
      selectTo(position);
    }, HOLD_MS);
  };
  const move = (event: PointerEvent) => {
    if (touch?.id !== event.pointerId) return;
    if (word) {
      selectTo(positionAt(event.clientX, event.clientY));
    } else {
      if (!isScrolling && Math.hypot(event.clientX - touch.x, event.clientY - touch.y) < MOVE_PX) return;
      clearTimeout(hold);
      isScrolling = true;
      const lineHeight = screen().height / terminal.rows;
      const lines = Math.trunc((touch.scrolledTo - event.clientY) / lineHeight);
      touch.scrolledTo -= lines * lineHeight;
      if (lines) terminal.scrollLines(lines);
    }
    if (event.cancelable) event.preventDefault();
  };
  const end = (event: PointerEvent) => {
    if (touch?.id !== event.pointerId) return;
    clearTimeout(hold);
    touch = null;
    if (event.type === 'pointercancel') return;
    if (word) {
      // Holding still has opened the menu already.
      if (container.hasAttribute('data-popup-open')) return;
      const { clientX, clientY } = event;
      container.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX, clientY }));
    } else if (!isScrolling) {
      terminal.focus();
      setSoftKeyboard(true);
    }
  };
  /** Browsers follow a touch with a mouse press, which would take the selection away again. */
  const keepSelection = (event: TouchEvent) => {
    if (word && event.cancelable) event.preventDefault();
  };

  container.addEventListener('pointerdown', down);
  container.addEventListener('pointermove', move, { passive: false });
  container.addEventListener('pointerup', end);
  container.addEventListener('pointercancel', end);
  container.addEventListener('touchend', keepSelection, { passive: false });
  return () => {
    clearTimeout(hold);
    container.removeEventListener('pointerdown', down);
    container.removeEventListener('pointermove', move);
    container.removeEventListener('pointerup', end);
    container.removeEventListener('pointercancel', end);
    container.removeEventListener('touchend', keepSelection);
  };
}
