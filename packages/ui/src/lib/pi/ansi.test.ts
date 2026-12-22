import { expect, test } from 'bun:test';

import { parseAnsiSegments, safeHyperlink, stripAnsi, THEME_BG_COLORS, THEME_COLORS } from './ansi';

const ESC = '\u001b[';
// A terminal screen can bring its own palette; elsewhere the app's colour applies.
const term = (name: string, app: string) => `var(--term-${name}, var(--${app}))`;
const tint = (name: string, status: string) =>
  `var(--term-${name}, var(--status-${status}-background, color-mix(in srgb, var(--status-${status}) 15%, transparent)))`;
const fg = (index: number) => `${ESC}38;2;1;1;${index}m`;

test.each([
  ['', []],
  ['array[0] = [38;2;1m', [{ text: 'array[0] = [38;2;1m' }]],
  [`${ESC}1mbold${ESC}22m ${ESC}2mdim${ESC}22m`, [{ text: 'bold', bold: true }, { text: ' ' }, { text: 'dim', dim: true }]],
  [`${ESC}3ma${ESC}23mb${ESC}4mc${ESC}24md${ESC}9me${ESC}29mf`, [
    { text: 'a', italic: true }, { text: 'b' }, { text: 'c', underline: true }, { text: 'd' }, { text: 'e', strikethrough: true }, { text: 'f' },
  ]],
  // One reset ends everything; an empty code is a reset.
  [`${ESC}1;2;3;4;7;9;31;41mall${ESC}mplain`, [
    { text: 'all', bold: true, dim: true, italic: true, underline: true, inverse: true, strikethrough: true, fg: term('ansi-1', 'status-error'), bg: tint('ansi-1', 'error') },
    { text: 'plain' },
  ]],
  [`${ESC}7ma${ESC}27mb`, [{ text: 'a', inverse: true }, { text: 'b' }]],
  [`${ESC}32ma${ESC}39mb${ESC}42mc${ESC}49md`, [{ text: 'a', fg: term('ansi-2', 'status-success') }, { text: 'b' }, { text: 'c', bg: tint('ansi-2', 'success') }, { text: 'd' }]],
  [`${ESC}90ma${ESC}97mb`, [{ text: 'a', fg: term('ansi-8', 'muted-foreground') }, { text: 'b', fg: term('ansi-15', 'foreground') }]],
  [`${ESC}100ma${ESC}107mb`, [{ text: 'a', bg: term('ansi-8', 'muted') }, { text: 'b', bg: term('ansi-15', 'surface-elevated') }]],
  // 256 colours: the 16 basic ones, a colour cube, then greys.
  [`${ESC}38;5;1ma${ESC}38;5;9mb${ESC}38;5;196mc${ESC}48;5;244md`, [
    { text: 'a', fg: term('ansi-1', 'status-error') }, { text: 'b', fg: term('ansi-9', 'status-error') },
    { text: 'c', fg: 'rgb(255, 0, 0)' }, { text: 'd', fg: 'rgb(255, 0, 0)', bg: 'rgb(128, 128, 128)' },
  ]],
  [`${ESC}38;2;244;114;182ma${ESC}48;2;50;60;70;1mb`, [
    { text: 'a', fg: 'rgb(244, 114, 182)' }, { text: 'b', fg: 'rgb(244, 114, 182)', bg: 'rgb(50, 60, 70)', bold: true },
  ]],
  // Unfinished colours and codes nobody knows change nothing.
  [`${ESC}38;5ma${ESC}48;2;1mb${ESC}38mc${ESC}999md`, [{ text: 'abcd' }]],
  // Pi's theme colours travel as rgb(1, 1, index).
  [`${fg(THEME_COLORS.indexOf('success'))}a${ESC}48;2;1;1;${THEME_BG_COLORS.indexOf('selectedBg')}mb`, [
    { text: 'a', fg: term('success', 'status-success') }, { text: 'b', fg: term('success', 'status-success'), bg: term('selectedBg', 'interactive-selection') },
  ]],
  // Cursor moves, modes, titles, and data for the terminal are not text.
  [`${ESC}2Ka${ESC}?25hb${ESC}?2004lc\u001b]0;title\u0007d\u001b_Gdata\u001b\\e`, [{ text: 'abcde' }]],
  // A link ends with its own mark, not with a colour reset.
  [`\u001b]8;;https://x.test/?a=1;b\u001b\\${ESC}36ma${ESC}0mb\u001b]8;;\u001b\\c`, [
    { text: 'a', fg: term('ansi-6', 'status-info'), href: 'https://x.test/?a=1;b' }, { text: 'b', href: 'https://x.test/?a=1;b' }, { text: 'c' },
  ]],
  ['\u001b]8;id=1;https://x.test/\u0007a\u001b]8;;\u0007b', [{ text: 'a', href: 'https://x.test/' }, { text: 'b' }]],
])('terminal text %j', (text, segments) => {
  expect(parseAnsiSegments(text)).toEqual(segments);
  expect(stripAnsi(text)).toBe(segments.map((segment) => segment.text).join(''));
});

test('every theme colour the server names has a colour here', () => {
  const shown = (names: readonly string[], code: string) => names.map((_, index) => {
    const [segment] = parseAnsiSegments(`${ESC}${code};2;1;1;${index}mx`);
    return (segment.fg ?? segment.bg)!.slice('var(--term-'.length).split(',')[0];
  });
  expect(shown(THEME_COLORS, '38')).toEqual([...THEME_COLORS]);
  expect(shown(THEME_BG_COLORS, '48')).toEqual([...THEME_BG_COLORS]);
});

test.each([
  ['https://x.test/a b', 'https://x.test/a%20b'],
  ['http://127.0.0.1:3000/', 'http://127.0.0.1:3000/'],
  ['javascript:alert(1)', undefined],
  ['file:///etc/passwd', undefined],
  ['not a url', undefined],
  [undefined, undefined],
])('a link to %s opens %s', (href, opens) => {
  expect(safeHyperlink(href)).toBe(opens as string);
});
