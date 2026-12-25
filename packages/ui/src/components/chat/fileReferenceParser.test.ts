import { expect, test } from 'bun:test';

import { isLocalReferenceHref, parseFileReference, toLocalLinkReference } from './fileReferenceParser';

/** `path@line:column-end`, as short as it can be. */
const show = (found: ReturnType<typeof parseFileReference>) => found && [
  found.path, found.line && `@${found.line}`, found.column && `:${found.column}`, found.endLine && `-${found.endLine}`,
].filter(Boolean).join('');

test.each<[string, string | null]>([
  ['', null],
  ['   ', null],
  ['src/a.ts', 'src/a.ts'],
  ['src/a.ts:42', 'src/a.ts@42'],
  ['src/a.ts:42:8', 'src/a.ts@42:8'],
  ['src/a.ts:42-58', 'src/a.ts@42-58'],
  ['src/a.ts:10-10', 'src/a.ts@10-10'],
  ['src/a.ts:20-10', null],
  ['src/a.ts:10-abc', 'src/a.ts'],
  ['src/a.ts#L42', 'src/a.ts@42'],
  ['src/a.ts#L42C8', 'src/a.ts@42:8'],
  ['src/a.ts#intro', 'src/a.ts'],
  ['Makefile:build', 'Makefile'],
  ['`src/a.ts:1-3`', 'src/a.ts@1-3'],
  ['src/a.ts:3),', 'src/a.ts@3'],
  ['src/a.ts:3; then', 'src/a.ts@3'],
  ['C:/repo/a.ts:5-9', 'C:/repo/a.ts@5-9'],
])('the file %p names in text is %p', (text, file) => {
  expect(show(parseFileReference(text))).toBe(file);
});

test.each<[string, string | null]>([
  ['file:///home/u/My%20Model.glb', '/home/u/My Model.glb'],
  ['file://localhost/home/u/a.png', '/home/u/a.png'],
  // The name is taken as given: no extension needed, and every space kept.
  ['file:///repo/BUILD', '/repo/BUILD'],
  ['file:///repo/My%20%20Model.glb', '/repo/My  Model.glb'],
  ['file:///repo/a.md%23b.txt', '/repo/a.md#b.txt'],
  ['file:///repo/a%3Bb.md#L4C3', '/repo/a;b.md@4:3'],
  ['file:///repo/notes.md#intro', '/repo/notes.md'],
  ['file:///C:/Users/a%20b/x.blend', 'C:/Users/a b/x.blend'],
  ['C:\\dir\\BUILD', 'C:\\dir\\BUILD'],
  ['D:/renders/a.png', 'D:/renders/a.png'],
  ['public/My%20Model.glb', 'public/My Model.glb'],
  ['src/a%23b.ts:12', 'src/a#b.ts@12'],
  ['100%.md', '100%.md'],
  // Another machine, a broken escape, a folder, and what is not a file at all.
  ['file://server/share/a.png', null],
  ['file:///home/u/%E0%A4%A.png', null],
  ['file:///repo/docs/', null],
  ['file:///', null],
  ['C:\\dir\\', null],
  ['docs/', null],
  ['https://example.com/a.png', null],
  ['//cdn.example.com/a.png', null],
  ['mailto:a@example.com', null],
  ['#install', null],
  ['?a.ts', null],
])('the file the link %p names is %p', (href, file) => {
  expect(show(toLocalLinkReference(href))).toBe(file);
  if (!href.startsWith('file:') && !href.endsWith('BUILD')) expect(isLocalReferenceHref(href)).toBe(file !== null);
});
