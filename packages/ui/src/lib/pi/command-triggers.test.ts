import { expect, test } from 'bun:test';

import { buildCommandPromptText, sanitizeCommandTriggers } from './command-triggers';

test.each([
  [undefined, '/run'],
  ['  fast\n/now\r\tplease\u0000 ', '/run fast /now  please'],
  ['a'.repeat(2_001), `/run ${'a'.repeat(2_000)}`],
])('a command\'s arguments stay on its one line (%#)', (args, prompt) => {
  expect(buildCommandPromptText('run', args)).toBe(prompt);
});

test('saved triggers keep only commands that can run, each under its own id', () => {
  expect(sanitizeCommandTriggers([
    { id: 'same', label: 'Valid', command: 'valid' },
    { id: 'same', label: 'Other', command: 'other', combo: 'Ctrl+K' },
    { id: 'bad', label: 'Path', command: 'nested/path' },
    { id: 'dot', label: 'Dot', command: '.hidden' },
  ])).toEqual([
    { id: 'same', label: 'Valid', command: 'valid' },
    { id: 'trigger-2-other', label: 'Other', command: 'other', combo: 'ctrl+k' },
  ]);
});
