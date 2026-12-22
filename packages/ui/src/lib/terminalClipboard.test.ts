import { expect, test } from 'bun:test';
import { isTerminalCopyKey } from './terminalClipboard';

const press = (keys: string) => {
  const parts = keys.split('+');
  const key = parts.at(-1)!;
  return {
    key,
    code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
    ctrlKey: parts.includes('Ctrl'),
    shiftKey: parts.includes('Shift'),
    metaKey: parts.includes('Cmd'),
    altKey: parts.includes('Alt'),
  };
};

test.each([
  ['Cmd+c', true, false],
  ['Ctrl+c', false, false],
  ['Cmd+v', false, false],
  ['Cmd+Shift+c', false, false],
  ['Ctrl+Shift+C', false, true],
  ['Ctrl+Insert', false, true],
  ['Ctrl+Shift+V', false, false],
  ['Shift+Insert', false, false],
  ['Ctrl+Alt+Shift+C', false, false],
])('%s copies the terminal selection on a Mac: %p, elsewhere: %p', (keys, mac, elsewhere) => {
  expect([isTerminalCopyKey(press(keys), true), isTerminalCopyKey(press(keys), false)]).toEqual([mac, elsewhere]);
});
