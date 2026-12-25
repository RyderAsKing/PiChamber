/**
 * ANSI escape handling and SGR segment parsing for text a Pi extension wrote.
 *
 * Pi's terminal extensions style status texts, widget lines, notices, and
 * dialog strings with SGR escapes: the 16 basic colours, 256 colours, or
 * 24-bit colour. A theme colour (`ctx.ui.theme.fg(color, text)`) travels as
 * the reserved 24-bit colour `rgb(1, 1, <index>)`:
 *   fg: \x1b[38;2;1;1;<index>m … \x1b[39m
 *   bg: \x1b[48;2;1;1;<index>m … \x1b[49m
 *
 * IMPORTANT: the index is the place in the two theme lists below, which must
 * name the same colours in the same order as
 * packages/web/server/lib/pi/session-daemon/extension-theme.js.
 */

import type { CSSProperties } from 'react';

const THEME_FOREGROUNDS = {
  accent: 'var(--primary)',
  border: 'var(--border)',
  borderAccent: 'var(--primary)',
  borderMuted: 'var(--border)',
  success: 'var(--status-success)',
  error: 'var(--status-error)',
  warning: 'var(--status-warning)',
  muted: 'var(--muted-foreground)',
  dim: 'var(--muted-foreground)',
  text: 'var(--foreground)',
  thinkingText: 'var(--muted-foreground)',
  scrollbarTrack: 'transparent',
  scrollbarThumb: 'var(--oc-scrollbar-thumb, var(--muted-foreground))',
  searchMatchText: 'var(--foreground)',
  userMessageText: 'var(--foreground)',
  customMessageText: 'var(--foreground)',
  customMessageLabel: 'var(--muted-foreground)',
  toolTitle: 'var(--tools-title)',
  toolOutput: 'var(--tools-description)',
  mdHeading: 'var(--markdown-heading1, var(--primary))',
  mdLink: 'var(--markdown-link, var(--primary))',
  mdLinkUrl: 'var(--muted-foreground)',
  mdCode: 'var(--markdown-inline-code, var(--syntax-string, var(--status-success)))',
  mdCodeBlock: 'var(--syntax-foreground, var(--foreground))',
  mdCodeBlockBorder: 'var(--tools-border, var(--border))',
  mdQuote: 'var(--markdown-blockquote, var(--muted-foreground))',
  mdQuoteBorder: 'var(--markdown-blockquote-border, var(--border))',
  mdHr: 'var(--markdown-hr, var(--border))',
  mdListBullet: 'var(--markdown-list-marker, var(--primary))',
  toolDiffAdded: 'var(--tools-edit-added, var(--status-success))',
  toolDiffRemoved: 'var(--tools-edit-removed, var(--status-error))',
  toolDiffContext: 'var(--muted-foreground)',
  syntaxComment: 'var(--syntax-comment, var(--muted-foreground))',
  syntaxKeyword: 'var(--syntax-keyword, var(--primary))',
  syntaxFunction: 'var(--syntax-function, var(--primary))',
  syntaxVariable: 'var(--syntax-variable, var(--foreground))',
  syntaxString: 'var(--syntax-string, var(--status-success))',
  syntaxNumber: 'var(--syntax-number, var(--status-warning))',
  syntaxType: 'var(--syntax-type, var(--status-info))',
  syntaxOperator: 'var(--syntax-operator, var(--foreground))',
  syntaxPunctuation: 'var(--syntax-punctuation, var(--muted-foreground))',
  thinkingOff: 'var(--muted-foreground)',
  thinkingMinimal: 'var(--muted-foreground)',
  thinkingLow: 'var(--muted-foreground)',
  thinkingMedium: 'var(--muted-foreground)',
  thinkingHigh: 'var(--muted-foreground)',
  thinkingXhigh: 'var(--muted-foreground)',
  thinkingMax: 'var(--muted-foreground)',
  bashMode: 'var(--primary)',
} as const;

const THEME_BACKGROUNDS = {
  selectedBg: 'var(--interactive-selection)',
  searchMatchBg: 'var(--interactive-selection)',
  userMessageBg: 'var(--surface-elevated, var(--card))',
  customMessageBg: 'var(--surface-muted)',
  toolPendingBg: 'var(--status-warning-background, color-mix(in srgb, var(--status-warning) 15%, transparent))',
  toolSuccessBg: 'var(--status-success-background, color-mix(in srgb, var(--status-success) 15%, transparent))',
  toolErrorBg: 'var(--status-error-background, color-mix(in srgb, var(--status-error) 15%, transparent))',
} as const;

export const THEME_COLORS = Object.keys(THEME_FOREGROUNDS);
export const THEME_BG_COLORS = Object.keys(THEME_BACKGROUNDS);

/** The 8 basic colours; the bright ones look the same in the app's theme. */
const BASIC_FOREGROUNDS = [
  'var(--muted-foreground)', // black
  'var(--status-error)', // red
  'var(--status-success)', // green
  'var(--status-warning)', // yellow
  'var(--status-info)', // blue
  'var(--primary)', // magenta
  'var(--status-info)', // cyan
  'var(--foreground)', // white
];

const statusTint = (status: string): string => (
  `var(--status-${status}-background, color-mix(in srgb, var(--status-${status}) 15%, transparent))`
);

const BASIC_BACKGROUNDS = [
  'var(--muted)',
  statusTint('error'),
  statusTint('success'),
  statusTint('warning'),
  statusTint('info'),
  'var(--surface-elevated)',
  statusTint('info'),
  'var(--surface-elevated)',
];

/**
 * Each colour can be overridden by `--term-<name>` (Pi's theme names,
 * `--term-ansi-0..15` for the basic colours, `--term-background` and
 * `--term-foreground`). Only extension surfaces set them, to draw with a
 * terminal palette; everywhere else the app's tokens apply.
 */
const termVar = (name: string, fallback: string): string => `var(--term-${name}, ${fallback})`;

const themeVars = (colors: Record<string, string>): string[] => (
  Object.entries(colors).map(([name, fallback]) => termVar(name, fallback))
);

interface Palette {
  theme: string[];
  /** Slots 0-15: the basic colours, then their bright ones. */
  basic: string[];
}

const paletteOf = (theme: Record<string, string>, basic: string[]): Palette => ({
  theme: themeVars(theme),
  basic: [...basic, ...basic].map((fallback, slot) => termVar(`ansi-${slot}`, fallback)),
});

const FOREGROUND = paletteOf(THEME_FOREGROUNDS, BASIC_FOREGROUNDS);
const BACKGROUND = paletteOf(THEME_BACKGROUNDS, BASIC_BACKGROUNDS);

const CUBE_STEPS = [0, 95, 135, 175, 215, 255];

/** One of the 256 colours: 16 basic ones, a 6×6×6 cube, then greys. */
const color256 = (code: number): string => {
  if (code > 255) return 'var(--foreground)';
  // A basic colour is named by its text variable for backgrounds too.
  if (code < 16) return FOREGROUND.basic[code];
  if (code >= 232) {
    const grey = 8 + (code - 232) * 10;
    return `rgb(${grey}, ${grey}, ${grey})`;
  }
  const cell = code - 16;
  const channels = [Math.floor(cell / 36), Math.floor(cell / 6) % 6, cell % 6];
  return `rgb(${channels.map((step) => CUBE_STEPS[step]).join(', ')})`;
};

/** The colour after a `38` or `48`, if it is complete, and how many codes it takes. */
const readExtendedColor = ([mode, ...codes]: number[], palette: Palette): { color?: string; length: number } => {
  if (mode === 5) return { color: codes.length > 0 ? color256(codes[0]) : undefined, length: 2 };
  if (mode !== 2) return { length: 0 };
  const [r, g, b] = codes;
  if (b === undefined) return { length: 4 };
  const theme = r === 1 && g === 1 ? palette.theme[b] : undefined;
  return { color: theme ?? `rgb(${r}, ${g}, ${b})`, length: 4 };
};

// CSI with its parameters and final byte, OSC, APC, other strings, and single escapes.
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001b(?:\[([0-?]*)[ -/]*([@-~])|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|_[^\u0007\u001b]*(?:\u0007|\u001b\\)|[PX^_][^\u001b]*\u001b\\|[@-Z\\-_])/g;

/** OSC 8 hyperlink: ESC ] 8 ; params ; URI ST. */
// eslint-disable-next-line no-control-regex
const HYPERLINK = /^\u001b\]8;[^;]*;(.*?)(?:\u0007|\u001b\\)$/;

/**
 * The URL to open for an OSC 8 hyperlink, or undefined when it is not an
 * http(s) URL. Programs choose these targets, so nothing else is linked.
 */
export function safeHyperlink(href: string | undefined): string | undefined {
  if (!href) return undefined;
  try {
    const url = new URL(href);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** Remove every ANSI escape sequence (colors, cursor moves, resets, OSC/APC). */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

/** Fast containment check so clean text skips regex work entirely. */
export function containsAnsiEscape(text: string): boolean {
  return text.includes('\u001b');
}

/** How text looks; a style that is off is left out. */
interface AnsiStyle {
  fg?: string;
  bg?: string;
  bold?: true;
  dim?: true;
  italic?: true;
  underline?: true;
  strikethrough?: true;
  inverse?: true;
}

export interface AnsiSegment extends AnsiStyle {
  text: string;
  /** Target of an OSC 8 hyperlink around this text, as the program sent it. */
  href?: string;
}

const STYLES_ON: Record<number, AnsiStyle> = {
  1: { bold: true },
  2: { dim: true },
  3: { italic: true },
  4: { underline: true },
  7: { inverse: true },
  9: { strikethrough: true },
};

const STYLES_OFF: Record<number, Array<keyof AnsiStyle>> = {
  22: ['bold', 'dim'],
  23: ['italic'],
  24: ['underline'],
  27: ['inverse'],
  29: ['strikethrough'],
  39: ['fg'],
  49: ['bg'],
};

/** The style after the codes of one `ESC[…m`. Codes nobody knows change nothing. */
const applySgr = (style: AnsiStyle, codes: number[]): AnsiStyle => {
  let next = { ...style };
  for (let index = 0; index < codes.length; index += 1) {
    const code = codes[index];
    if (code === 0) next = {};
    else if (code in STYLES_ON) Object.assign(next, STYLES_ON[code]);
    else if (code in STYLES_OFF) for (const key of STYLES_OFF[code]) delete next[key];
    else if (code >= 30 && code <= 37) next.fg = FOREGROUND.basic[code - 30];
    else if (code >= 90 && code <= 97) next.fg = FOREGROUND.basic[code - 82];
    else if (code >= 40 && code <= 47) next.bg = BACKGROUND.basic[code - 40];
    else if (code >= 100 && code <= 107) next.bg = BACKGROUND.basic[code - 92];
    else if (code === 38 || code === 48) {
      const { color, length } = readExtendedColor(codes.slice(index + 1), code === 38 ? FOREGROUND : BACKGROUND);
      if (color) next[code === 38 ? 'fg' : 'bg'] = color;
      index += length;
    }
  }
  return next;
};

const STYLE_KEYS = [
  'fg', 'bg', 'bold', 'dim', 'italic', 'underline', 'strikethrough', 'inverse', 'href',
] as const satisfies ReadonlyArray<keyof AnsiSegment>;

/** Parses ANSI escape sequences into styled text segments. */
export function parseAnsiSegments(text: string): AnsiSegment[] {
  if (!text) return [];
  if (!containsAnsiEscape(text)) return [{ text }];

  const segments: AnsiSegment[] = [];
  let style: AnsiStyle = {};
  let href: string | undefined;
  const pushText = (chunk: string) => {
    if (!chunk) return;
    const segment: AnsiSegment = { text: chunk, ...style, ...(href ? { href } : {}) };
    const previous = segments.at(-1);
    if (previous && STYLE_KEYS.every((key) => previous[key] === segment[key])) previous.text += chunk;
    else segments.push(segment);
  };

  let end = 0;
  for (const match of text.matchAll(ANSI_PATTERN)) {
    pushText(text.slice(end, match.index));
    end = match.index + match[0].length;
    const [escape, params, finalByte] = match;
    const link = HYPERLINK.exec(escape);
    // An empty URI ends the link. SGR resets leave it alone, as in a terminal.
    if (link) href = link[1] || undefined;
    // Only a plain colour sequence styles text; everything else is dropped.
    else if (finalByte === 'm' && /^[0-9;]*$/.test(params)) style = applySgr(style, params.split(';').map(Number));
  }
  pushText(text.slice(end));
  return segments;
}

/** Inline style for one parsed ANSI segment; `undefined` when unstyled. */
export const renderSegmentStyle = (segment: AnsiSegment): CSSProperties | undefined => {
  const { inverse } = segment;
  const fg = inverse ? segment.bg ?? termVar('background', 'var(--surface-background, var(--background))') : segment.fg;
  const bg = inverse ? segment.fg ?? termVar('foreground', 'var(--foreground)') : segment.bg;
  const lines = [segment.underline && 'underline', segment.strikethrough && 'line-through'].filter(Boolean).join(' ');
  const style: CSSProperties = {
    ...(fg ? { color: fg } : {}),
    ...(bg ? { backgroundColor: bg } : {}),
    ...(segment.bold ? { fontWeight: 600 } : {}),
    ...(segment.dim ? { opacity: 0.65 } : {}),
    ...(segment.italic ? { fontStyle: 'italic' } : {}),
    ...(lines ? { textDecoration: lines } : {}),
  };
  return Object.keys(style).length > 0 ? style : undefined;
};
