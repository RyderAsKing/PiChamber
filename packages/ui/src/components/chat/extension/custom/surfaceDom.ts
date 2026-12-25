import { stripAnsi } from '@/lib/pi/ansi';

export const surfaceSelector = (surfaceId: string): string => `[data-extension-surface="${CSS.escape(surfaceId)}"]`;

export const focusSurfaceElement = (surfaceId: string): void => {
  document.querySelector<HTMLElement>(surfaceSelector(surfaceId))?.focus({ preventScroll: true });
};

/** Px height of one row of cells. */
export const LINE_HEIGHT = 18;
/** Inset of the overlay screen inside the chat pane, in px. */
export const SCREEN_PAD = 12;
/** Rows a touch screen keeps free under overlays for the key bar. */
export const KEY_BAR_ROWS = 3;
export const MONO = 'font-mono text-[13px] leading-[18px] [font-variant-ligatures:none]';

/** The frame as plain text: colours dropped, trailing spaces and blank lines trimmed. */
export const surfaceFrameText = (lines: readonly string[]): string => {
  const plain = lines.map((line) => stripAnsi(line).trimEnd());
  while (plain.length > 0 && plain[plain.length - 1] === '') plain.pop();
  return plain.join('\n');
};
