/** An extension's own drawing of its message (`registerMessageRenderer`), made fit for the chat. */

import { parseAnsiSegments, stripAnsi } from './ansi';
import { asRecord } from './extension-values';
import type { PiExtensionMessageRender } from './types';

const asStringLines = (value: unknown): string[] | undefined => (
  Array.isArray(value) && value.length > 0 && value.every((line) => typeof line === 'string') ? value : undefined
);

/**
 * Accept a daemon-supplied message render (`registerMessageRenderer`
 * output). The daemon sanitizes, redacts, and caps these lines; this only
 * drops malformed shapes so a corrupt payload degrades to the raw fallback
 * instead of breaking the transcript. A valid `message` with an invalid
 * `messageExpanded` keeps the collapsed lines and drops the expanded view.
 */
export const sanitizeExtensionMessageRender = (value: unknown): PiExtensionMessageRender | undefined => {
  const record = asRecord(value);
  const message = asStringLines(record?.message);
  return message && { message, messageExpanded: asStringLines(record?.messageExpanded) };
};

// eslint-disable-next-line no-control-regex
const SGR = /\u001b\[([\d;]*)m/g;

/** The line without background colours: SGR 40–49, 100–107, and 48;5;n / 48;2;r;g;b. */
const withoutBackground = (line: string): string => line.replace(SGR, (whole, params: string) => {
  if (!params) return whole;
  const codes = params.split(';');
  const kept: string[] = [];
  for (let i = 0; i < codes.length; i += 1) {
    const code = Number(codes[i]);
    if (code === 48) {
      i += codes[i + 1] === '5' ? 2 : codes[i + 1] === '2' ? 4 : 0;
      continue;
    }
    if ((code >= 40 && code <= 49) || (code >= 100 && code <= 107)) continue;
    kept.push(codes[i]);
  }
  return kept.length ? `\u001b[${kept.join(';')}m` : '';
});

/** Cut `count` leading spaces, stepping over escapes so styling stays. */
const withoutLeadingSpaces = (line: string, count: number): string => {
  let left = count;
  // eslint-disable-next-line no-control-regex
  return line.replace(/^(?:\u001b\[[\d;]*m| )+/, (lead) => lead.replace(/ /g, (space) => {
    left -= 1;
    return left >= 0 ? '' : space;
  }));
};

/** How far a line sits in; a space under a background is drawn, not an indent. */
const indentOf = (line: string): number => {
  let spaces = 0;
  for (const { text, bg } of parseAnsiSegments(line)) {
    if (bg) return spaces;
    const lead = text.length - text.trimStart().length;
    spaces += lead;
    if (lead < text.length) return spaces;
  }
  return spaces;
};

const isBlank = (line: string): boolean => !stripAnsi(line).trim();

// `Press the expand key for full output`, `ctrl+o to expand`: keys of Pi's terminal.
const TERMINAL_KEY_HINT = /^\s*(?:press\s+(?:the\s+[\w-]+\s+key|\S+)\s+(?:for|to)\s.+|[\w-]+\+[\w-]+\s+to\s+(?:expand|collapse)\b.*)$/i;

/**
 * A message render as the chat's frame shows it. A terminal box fills its
 * lines with one background and pads them to the terminal's width, which in
 * the chat reads as stripes with gaps and scrolls sideways; so one fill over
 * every line goes (the frame is the box), and so do the padding rows, the
 * common indent, and trailing spaces. With `dropKeyHints` (the chat has its
 * own Show more), lines that name a terminal key to expand go too.
 */
export const tidyMessageRender = (lines: readonly string[], options: { dropKeyHints?: boolean } = {}): string[] => {
  const fills = new Set(lines.flatMap(parseAnsiSegments).map((segment) => segment.bg));
  const isBox = fills.size === 1 && !fills.has(undefined);
  const tidy = lines
    .map((line) => (isBox ? withoutBackground(line) : line))
    // Spaces under a background are drawn (a bar), not padding.
    // eslint-disable-next-line no-control-regex
    .map((line) => (parseAnsiSegments(line).at(-1)?.bg ? line : line.replace(/(?:[ \t]|\u001b\[[\d;]*m)+$/, '')))
    .filter((line) => !(options.dropKeyHints && TERMINAL_KEY_HINT.test(stripAnsi(line))));
  while (tidy.length > 0 && isBlank(tidy[0])) tidy.shift();
  while (tidy.length > 0 && isBlank(tidy[tidy.length - 1])) tidy.pop();
  const indent = Math.min(...tidy.filter((line) => !isBlank(line)).map(indentOf));
  return indent > 0 ? tidy.map((line) => withoutLeadingSpaces(line, indent)) : tidy;
};

/**
 * Whether a message render only redraws the message's own text for the
 * terminal: no colour or weight of its own (one background fill at most, the
 * terminal box's), and its characters are the text's, hard-wrapped. The chat
 * then shows the text, which can wrap and read as a report or Markdown,
 * instead of a fixed-width copy with key hints that only work in a terminal.
 * The full view (`messageExpanded`) is the one compared.
 */
export const renderRestatesText = (render: PiExtensionMessageRender | undefined, text: string | undefined): boolean => {
  const lines = render?.messageExpanded ?? render?.message;
  if (!lines?.length || !text?.trim()) return false;
  const segments = lines.flatMap(parseAnsiSegments);
  const isPlain = segments.every((segment) => Object.keys(segment).every((key) => key === 'text' || key === 'bg'));
  if (!isPlain || new Set(segments.map((segment) => segment.bg)).size > 1) return false;
  const squash = (value: string) => stripAnsi(value).replace(/\s+/g, '');
  const drawn = squash(lines.join(''));
  const said = squash(text);
  // Mostly the text, not a summary of it: a heading or two may be left out.
  return drawn.length > 0 && said.includes(drawn) && drawn.length >= said.length * 0.8;
};
