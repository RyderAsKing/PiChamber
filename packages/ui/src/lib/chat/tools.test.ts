import { expect, test } from 'bun:test';
import {
  buildNewFilePatch, countPatchLines, describeTool, describeToolCall, formatToolInput, getFirstChangedLine,
  getToolPatch, getToolSkillName, normalizeToolName, parseJsonOutput,
} from './tools';
import type { ToolPart } from './types';

const call = (tool: string, input: unknown, metadata?: unknown) =>
  ({ id: 't1', type: 'tool', tool, state: { status: 'completed', input, metadata } } as ToolPart);

test.each<[unknown, string, string, string]>([
  ['read', 'read', 'Read file', 'reading files'],
  ['functions.Bash:12', 'bash', 'Shell command', 'executing commands'],
  [' web_search ', 'web_search', 'Web search', 'using web search'],
  [undefined, '', '', 'using '],
])('the tool %p is %p, titled %p', (sent, name, title, doing) => {
  expect(normalizeToolName(sent)).toBe(name);
  expect(describeTool(name)).toMatchObject({ title, doing });
});

test.each<[string, unknown, ReturnType<typeof describeToolCall>]>([
  ['edit', { path: '/repo/src/a.ts' }, { path: 'src/a.ts' }],
  ['ls', { path: '/elsewhere' }, { path: '/elsewhere' }],
  ['read', {}, {}],
  ['bash', { command: ' npm test\nnpm run lint' }, { text: 'npm test' }],
  ['bash', { command: 'x'.repeat(200) }, { text: 'x'.repeat(100) }],
  ['grep', { pattern: 'foo', path: 'src' }, { text: 'foo' }],
  ['subagent', { agent: 'scout', task: 'Map it' }, { text: 'scout · Map it' }],
  ['deploy', { description: 'To staging' }, { text: 'To staging' }],
  ['deploy', 'not an object', { text: '' }],
])('%s says which call it is', (tool, input, expected) => {
  expect(describeToolCall(call(tool, input), '/repo')).toEqual(expected);
});

test('only a read that Pi marks as a skill has a skill name', () => {
  const skill = { pichamber: { skill: { name: ' review ' } } };
  expect(getToolSkillName(call('read', {}, skill))).toBe('review');
  expect(getToolSkillName(call('bash', {}, skill))).toBe('');
  expect(getToolSkillName(call('read', {}, { pichamber: 'x' }))).toBe('');
});

const moved = '--- a/a.ts\n+++ b/a.ts\n@@ -42,2 +42,2 @@\n same\n-before\n+after\n ';
test.each<[string, string, number | undefined, { added: number; removed: number }]>([
  ['past the unchanged lines', moved, 43, { added: 1, removed: 1 }],
  ['the start of the change when lines only went away', '@@ -7,2 +7 @@\n same\n-old', 7, { added: 0, removed: 1 }],
  ['past a removed SQL comment', '--- a/a.sql\n+++ b/a.sql\n@@ -3,2 +3,2 @@\n--- old\n-x\n+++ y\n+z', 3, { added: 2, removed: 2 }],
  ['a file emptied', '@@ -1 +0,0 @@\n-old', 1, { added: 0, removed: 1 }],
  ['unknown without a patch', '', undefined, { added: 0, removed: 0 }],
])('the first changed line is %s', (_name, patch, line, counts) => {
  expect(getFirstChangedLine(patch)).toBe(line);
  expect(countPatchLines(patch)).toEqual(counts);
});

test('an edit\'s patch is its unified patch, untouched, else the older text', () => {
  expect(getToolPatch(call('edit', {}, { patch: moved, diff: 'old' }))).toBe(moved);
  expect(getToolPatch(call('edit', {}, { patch: ' ', diff: 'old' }))).toBe('old');
  expect(getToolPatch(call('edit', {}))).toBe('');
});

test('a written file reads as all new lines', () => {
  expect(buildNewFilePatch('/repo/a.ts', 'one\r\ntwo')).toBe('--- /dev/null\n+++ b/repo/a.ts\n@@ -0,0 +1,2 @@\n+one\n+two');
});

test('an extension tool\'s input is named values, and only objects and arrays are JSON output', () => {
  expect(formatToolInput({ issueId: 7, dry_run: true, none: null, blank: '', list: [1] })).toBe('Issue id: 7\nDry run: Yes\nList: [\n  1\n]');
  expect(formatToolInput({ content: 'As it is', path: 'a' })).toBe('As it is');
  expect(['{"a":1}', ' [1]\n', '12', '{broken}', ''].map(parseJsonOutput)).toEqual([{ a: 1 }, [1], undefined, undefined, undefined]);
});
