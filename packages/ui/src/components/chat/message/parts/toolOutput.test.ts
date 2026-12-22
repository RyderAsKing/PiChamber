import { describe, expect, test } from 'bun:test';

import { getStreamingOutputAppend, lastOutputLines, renderTerminalOutput } from './toolOutput';

const E = '\x1b';

describe('a command’s output is what its terminal would show at the end', () => {
  test.each([
    ['plain text as it is', 'a\nb', 'a\nb'],
    ['colours gone', `${E}[1;32mok${E}[0m`, 'ok'],
    ['a line written over', '10%\r100%', '100%'],
    ['a shorter line over a longer one', 'abc\rx', 'xbc'],
    ['Windows line ends', 'a\r\nb', 'a\nb'],
    ['a character taken back', 'ab\b\b\bx', 'xb'],
    ['two lines up, then on', `a\nb\nc${E}[2A!`, 'a!\nb\nc'],
    ['past the top', `a${E}[9Ab`, 'ab'],
    ['down below the last line', `a${E}[2Bb`, 'a\n\n b'],
    ['right, left and to a column', `ab${E}[2Cc${E}[4Dx${E}[1Gy`, 'yx  c'],
    ['home, and to a place', `ab\ncd${E}[Hx${E}[2;2Hy`, 'xb\ncy'],
    ['the rest of a line cleared', `abcd\r${E}[2C${E}[K`, 'ab'],
    ['the start of a line cleared', `abcd${E}[3D${E}[1K`, '  cd'],
    ['a whole line cleared', `abcd${E}[2K`, ''],
    ['a window title gone, both endings', `${E}]0;title\x07a${E}]8;;http://x${E}\\b`, 'ab'],
    ['a two-character code gone', `${E}(a`, 'a'],
    ['a code cut off at the end', `a${E}[3`, 'a'],
    ['a title cut off at the end', `a${E}]0;ti`, 'a'],
  ])('%s', (_name, output, shown) => {
    expect(renderTerminalOutput(output)).toBe(shown);
  });

  test('a far jump cannot fill the memory', () => {
    expect(renderTerminalOutput(`${E}[999999999;999999999Hx`).length < 200_010).toBe(true);
  });
});

test.each([
  ['a\nb\nc', 2, 'b\nc'],
  ['a\nb', 2, 'a\nb'],
  ['a\nb\n', 2, 'b\n'],
  ['a\nb', 0, 'a\nb'],
])('of %j the last %d lines are %j', (output, count, shown) => {
  expect(lastOutputLines(output, count)).toBe(shown);
});

test('a live log grows by what is new, or is drawn again', () => {
  expect(getStreamingOutputAppend('ab', 'abc')).toBe('c');
  expect(getStreamingOutputAppend('ab', 'xbc')).toBe(undefined);
});
