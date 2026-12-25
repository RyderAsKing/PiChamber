import { expect, test } from 'bun:test';
import type { ChatMessageEntry } from '@/components/chat/lib/turns/types';
import type { Part } from '@/lib/chat/types';
import { getLastTurnDiffs, parseRangeDiff } from './diffTurnUtils';

const patch = (path: string) => `--- ${path}\n+++ ${path}\n@@ -1,2 +1,3 @@\n same\n-old\n+new\n+more`;
const call = (tool: string, path: string, metadata: unknown, status = 'completed'): Part =>
  ({ id: `${tool}-${path}`, type: 'tool', tool, state: { status, input: { path }, metadata } } as Part);
const turn = (id: string, ...parts: Part[]): ChatMessageEntry[] => [
  { info: { id, role: 'user', sessionID: 's1', time: { created: 1 } }, parts: [{ id: `${id}-text`, type: 'text', text: 'Do it' }] },
  { info: { id: `${id}-reply`, role: 'assistant', parentID: id, sessionID: 's1', time: { created: 2, completed: 3 } }, parts },
];
const shown = (...messages: ChatMessageEntry[][]) =>
  getLastTurnDiffs(messages.flat(), '/repo').map(({ file, additions, deletions, patch: body }) => [file, additions, deletions, Boolean(body)]);

test.each<[string, ChatMessageEntry[][], ReturnType<typeof shown>]>([
  ['the files as Pi reported them, beside the folder', [turn('u1', call('edit', '/repo/src/a.ts', { patch: patch('a.ts') }), call('edit', 'b.ts', { patch: patch('b.ts') }))],
    [['src/a.ts', 2, 1, true], ['b.ts', 2, 1, true]]],
  ['a file edited twice adds up, and its diff is left to Git', [turn('u1', call('edit', 'a.ts', { patch: patch('a.ts') }), call('edit', '/repo/a.ts', { patch: patch('a.ts') }))],
    [['a.ts', 4, 2, false]]],
  ['a written file has no patch of its own', [turn('u1', call('write', 'a.ts', undefined))], [['a.ts', 0, 0, false]]],
  ['nor does the numbered text older versions of Pi wrote', [turn('u1', call('edit', 'a.ts', { diff: '-1 old\n+1 new' }))], [['a.ts', 1, 1, false]]],
  ['only the newest turn that changed something', [turn('u1', call('edit', 'a.ts', {})), turn('u2', call('edit', 'b.ts', {})), turn('u3', call('read', 'c.ts', {}))],
    [['b.ts', 0, 0, false]]],
  ['nothing for an edit that failed', [turn('u1', call('edit', 'a.ts', {}, 'error'))], []],
])('the last turn changed %s', (_name, messages, expected) => {
  expect(shown(...messages)).toEqual(expected);
});

test('a branch diff lists each file with its own patch and status', () => {
  const file = (from: string, to: string, body: string) => `diff --git a/${from} b/${to}\n${body}\n`;
  const added = file('n.ts', 'n.ts', 'new file mode 100644\n--- /dev/null\n+++ b/n.ts\n@@ -0,0 +1 @@\n+one');
  const removed = file('o.ts', 'o.ts', 'deleted file mode 100644\n--- a/o.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-one');
  const moved = file('a b.ts', 'c.ts', 'similarity index 100%\nrename from a b.ts\nrename to c.ts');
  // Git quotes a name with anything but plain characters in it.
  const quoted = 'diff --git "a/caf\\303\\251 \\"b\\".ts" "b/caf\\303\\251 \\"b\\".ts"\n@@ -1 +1 @@\n-a\n+b\n';
  const toQuoted = 'diff --git a/c.ts "b/tab\\there \\360\\237\\230\\200.ts"\nsimilarity index 100%\nrename from c.ts\nrename to x\n';
  expect(parseRangeDiff(quoted + toQuoted).map(({ file: name }) => name)).toEqual(['café "b".ts', 'tab\there 😀.ts']);
  expect(parseRangeDiff(added + removed + moved)).toEqual([
    { file: 'n.ts', status: 'added', additions: 1, deletions: 0, patch: added },
    { file: 'o.ts', status: 'deleted', additions: 0, deletions: 1, patch: removed },
    { file: 'c.ts', status: 'renamed', additions: 0, deletions: 0, patch: moved },
  ]);
  expect(parseRangeDiff('')).toEqual([]);
});
