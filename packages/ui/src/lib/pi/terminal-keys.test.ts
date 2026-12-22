import { describe, expect, test } from 'bun:test';

import { bracketedPaste, encodeMouseReport, encodeTerminalKey, textEditInput } from './terminal-keys';

/** `ctrl+shift+C` as the keyboard event a browser sends for it. */
const press = (chord: string, altGraph = false) => {
  const parts = chord.split('+');
  const key = parts.pop() ?? '';
  return encodeTerminalKey({
    key,
    ctrlKey: parts.includes('ctrl'),
    altKey: parts.includes('alt'),
    metaKey: parts.includes('meta'),
    shiftKey: parts.includes('shift'),
    ...(altGraph ? { getModifierState: (name: string) => name === 'AltGraph' } : {}),
  });
};

test.each([
  ['a', 'a'], ['shift+A', 'A'], ['é', 'é'], ['😀', '😀'],
  ['Enter', '\r'], ['Escape', '\x1b'], ['Tab', '\t'], ['shift+Tab', '\x1b[Z'], ['Backspace', '\x7f'],
  ['ArrowUp', '\x1b[A'], ['ctrl+ArrowLeft', '\x1b[1;5D'], ['shift+End', '\x1b[1;2F'], ['Delete', '\x1b[3~'], ['alt+PageDown', '\x1b[6;3~'],
  ['ctrl+c', '\x03'], ['ctrl+shift+C', '\x03'], ['ctrl+alt+x', '\x1b\x18'], ['alt+b', '\x1bb'], ['ctrl+ ', '\x00'],
  // Pi reads these CSI-u codes as shift+enter and ctrl+enter.
  ['shift+Enter', '\x1b[13;2u'], ['ctrl+Enter', '\x1b[13;5u'], ['ctrl+shift+Enter', '\x1b[13;6u'], ['alt+Enter', '\x1b\r'],
  // Windows reports AltGr as Ctrl+Alt: AltGr+8 on a German layout types `[`.
  ['ctrl+alt+[', '['], ['ctrl+alt+@', '@'], ['ctrl+alt+€', '€'],
  // The browser keeps these.
  ['meta+c', null], ['F5', null], ['shift+Shift', null], ['ctrl+1', null],
])('%s sends %j', (chord, sent) => {
  expect(press(chord)).toBe(sent);
});

test('AltGr types its character even where Ctrl+Alt would be a chord', () => {
  expect(press('ctrl+alt+q', true)).toBe('q');
});

test('a paste is wrapped, without markers of its own', () => {
  expect(bracketedPaste('a\nx\x1b[201~y')).toBe('\x1b[200~a\nxy\x1b[201~');
});

describe('mouse reports', () => {
  test.each([
    [{ action: 'press' as const }, '\x1b[<0;3;2M'],
    [{ action: 'release' as const }, '\x1b[<0;3;2m'],
    [{ action: 'drag' as const }, '\x1b[<32;3;2M'],
    [{ action: 'press' as const, button: 2 as const }, '\x1b[<2;3;2M'],
    [{ action: 'wheel-up' as const }, '\x1b[<64;3;2M'],
    [{ action: 'wheel-down' as const, button: 2 as const }, '\x1b[<65;3;2M'],
    [{ action: 'press' as const, shiftKey: true, altKey: true, ctrlKey: true }, '\x1b[<28;3;2M'],
    [{ action: 'press' as const, col: -3, row: -0.5 }, '\x1b[<0;1;1M'],
    [{ action: 'press' as const, col: 4.9, row: 0.2 }, '\x1b[<0;5;1M'],
  ])('%j', (event, sent) => {
    expect(encodeMouseReport({ button: 0, col: 2, row: 1, shiftKey: false, altKey: false, ctrlKey: false, ...event })).toBe(sent);
  });
});

test.each([
  ['', 'he', 'he'],
  ['he', 'hel', 'l'],
  ['teh', 'the', '\x7f\x7fhe'],
  ['word', '', '\x7f\x7f\x7f\x7f'],
  ['same', 'same', ''],
  // One Backspace per character, not per UTF-16 unit.
  ['a😀', 'a', '\x7f'],
  ['', 'one\ntwo', 'one\rtwo'],
])('a phone keyboard turning %j into %j sends %j', (before, after, sent) => {
  expect(textEditInput(before, after)).toBe(sent);
});
