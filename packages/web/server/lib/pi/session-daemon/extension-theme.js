/**
 * PiChamber Theme implementation for pi extensions.
 *
 * Implements the full public Theme interface from Pi SDK (@earendil-works/pi-coding-agent).
 * Encodes semantic ThemeColor (fg) and ThemeBg (bg) values as standard SGR truecolor
 * escape sequences with a reserved marker tuple (r=1, g=1, b=index):
 *   fg: \x1b[38;2;1;1;<index>m … \x1b[39m
 *   bg: \x1b[48;2;1;1;<index>m … \x1b[49m
 *
 * Width-measuring code (such as pi-tui visibleWidth) treats these as standard ANSI
 * SGR sequences, while PiChamber UI parses the marker into theme CSS variables.
 *
 * IMPORTANT: THEME_COLORS and THEME_BG_COLORS must stay strictly in sync with
 * packages/ui/src/lib/pi/ansi.ts on the client side.
 */

export const THEME_COLORS = Object.freeze([
  'accent',
  'border',
  'borderAccent',
  'borderMuted',
  'success',
  'error',
  'warning',
  'muted',
  'dim',
  'text',
  'thinkingText',
  'scrollbarTrack',
  'scrollbarThumb',
  'searchMatchText',
  'userMessageText',
  'customMessageText',
  'customMessageLabel',
  'toolTitle',
  'toolOutput',
  'mdHeading',
  'mdLink',
  'mdLinkUrl',
  'mdCode',
  'mdCodeBlock',
  'mdCodeBlockBorder',
  'mdQuote',
  'mdQuoteBorder',
  'mdHr',
  'mdListBullet',
  'toolDiffAdded',
  'toolDiffRemoved',
  'toolDiffContext',
  'syntaxComment',
  'syntaxKeyword',
  'syntaxFunction',
  'syntaxVariable',
  'syntaxString',
  'syntaxNumber',
  'syntaxType',
  'syntaxOperator',
  'syntaxPunctuation',
  'thinkingOff',
  'thinkingMinimal',
  'thinkingLow',
  'thinkingMedium',
  'thinkingHigh',
  'thinkingXhigh',
  'thinkingMax',
  'bashMode',
]);

export const THEME_BG_COLORS = Object.freeze([
  'selectedBg',
  'searchMatchBg',
  'userMessageBg',
  'customMessageBg',
  'toolPendingBg',
  'toolSuccessBg',
  'toolErrorBg',
]);

const marker = (index) => Object.freeze({ kind: 'rgb', r: 1, g: 1, b: index });
const COLORS = Object.freeze(Object.fromEntries(
  [THEME_COLORS, THEME_BG_COLORS].flatMap((names) => names.map((name, index) => [name, marker(index)])),
));

const wrap = (start, text, end) => `\x1b[${start}m${text}\x1b[${end}m`;
const getFgAnsi = (name) => (THEME_COLORS.includes(name) ? `\x1b[38;2;1;1;${THEME_COLORS.indexOf(name)}m` : '');
const getBgAnsi = (name) => (THEME_BG_COLORS.includes(name) ? `\x1b[48;2;1;1;${THEME_BG_COLORS.indexOf(name)}m` : '');
const fg = (color, text) => (getFgAnsi(color) ? `${getFgAnsi(color)}${text}\x1b[39m` : text);
const bg = (color, text) => (getBgAnsi(color) ? `${getBgAnsi(color)}${text}\x1b[49m` : text);

/** A name, `rgb` or `indexed` colour as SGR. Other kinds (oklch) have no SGR form here and stay unstyled. */
const colorAnsi = (color, code, ansiOfName) => {
  if (typeof color === 'string') return ansiOfName(color);
  if (color?.kind === 'rgb') return `\x1b[${code};2;${[color.r, color.g, color.b].map(Math.round).join(';')}m`;
  if (color?.kind === 'indexed') return `\x1b[${code};5;${Math.round(color.index)}m`;
  return '';
};

const style = (text, options = {}) => {
  const foreground = colorAnsi(options.fg, 38, getFgAnsi);
  const background = colorAnsi(options.bg, 48, getBgAnsi);
  // Outermost first; each style closes in reverse order.
  const styles = [
    foreground && [foreground, '\x1b[39m'],
    background && [background, '\x1b[49m'],
    (options.bold || options.dim) && [`${options.bold ? '\x1b[1m' : ''}${options.dim ? '\x1b[2m' : ''}`, '\x1b[22m'],
    options.italic && ['\x1b[3m', '\x1b[23m'],
    options.underline && ['\x1b[4m', '\x1b[24m'],
    options.inverse && ['\x1b[7m', '\x1b[27m'],
    options.strikethrough && ['\x1b[9m', '\x1b[29m'],
  ].filter(Boolean);
  return `${styles.map(([start]) => start).join('')}${text}${styles.map(([, end]) => end).reverse().join('')}`;
};

const THEME = {
  name: 'pichamber',
  // The daemon serves clients with different themes and has no terminal of its own.
  appearance: 'dark',
  colors: COLORS,
  style,
  fg,
  bg,
  bold: (text) => wrap(1, text, 22),
  italic: (text) => wrap(3, text, 23),
  underline: (text) => wrap(4, text, 24),
  inverse: (text) => wrap(7, text, 27),
  strikethrough: (text) => wrap(9, text, 29),
  getFgAnsi,
  getBgAnsi,
  getColorMode: () => 'truecolor',
  getThinkingBorderColor: (level) => {
    const name = `thinking${String(level ?? '').replace(/^./, (first) => first.toUpperCase())}`;
    return (text) => fg(THEME_COLORS.includes(name) ? name : 'thinkingOff', text);
  },
  getBashModeBorderColor: () => (text) => fg('bashMode', text),
};

/** Pi's whole public Theme interface. */
export const createExtensionTheme = () => ({ ...THEME });
