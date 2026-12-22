import { expect, test } from 'bun:test';
import { createFileTreeStatusIndex } from './fileTreeStatus';
import { detectFileLineEnding, getAncestorPaths, getDisplayPath, isPathWithinRoot } from './filesViewModel';
import { getNameFromPath, getParentWithin, resolveChildPath } from './mobileFilesPaths';
import { didFileStatChange } from './useFileStatReconciliation';

// Path, project folder → inside it, how it is shown, the folders between.
test.each([
  ['/repo/a/b.ts', '/repo', true, 'a/b.ts', ['/repo/a']],
  ['/repo', '/repo', true, '', []],
  ['/repo2/x.ts', '/repo', false, '/repo2/x.ts', []],
  ['/bin/bash', '/', true, 'bin/bash', ['/bin']],
  ['relative', '/', false, 'relative', []],
  ['C:\\app\\src\\', 'C:/', true, 'app/src', ['C:/app']],
  ['c:/app/x', 'C:/', true, 'app/x', ['C:/app']],
  ['D:/app', 'C:/', false, 'D:/app', []],
] as const)('%s in %s', (path, root, inside, shown, between) => {
  expect([isPathWithinRoot(path, root), getDisplayPath(root, path), getAncestorPaths(path, root)]).toEqual([inside, shown, [...between]]);
});

test('on a phone, folders lead up to the project and no further', () => {
  expect(getParentWithin('/home/repo/src/lib', '/home/repo')).toBe('/home/repo/src');
  expect(getParentWithin('/home/repo', '/home/repo')).toBeNull();
  expect(getParentWithin('/bin', '/')).toBe('/');
  expect(getParentWithin('/', '/')).toBeNull();
  expect(getParentWithin('C:/app', 'C:/')).toBe('C:/');
  expect([resolveChildPath('src/', '/repo'), resolveChildPath('/bin', '/repo'), resolveChildPath('bin', '/')]).toEqual(['/repo/src', '/bin', '/bin']);
  expect([getNameFromPath('/home/repo/'), getNameFromPath('/')]).toEqual(['repo', '/']);
});

test.each([['a\nb\r\n', '\n'], ['a\r\nb\r\nc\n', '\r\n'], ['none', '\n'], ['\n\r\n\r\n', '\r\n']] as const)('%j ends its lines with %j', (text, ending) => {
  expect(detectFileLineEnding(text)).toBe(ending);
});

// Staged code, unstaged code → the file's mark, then what its folder counts.
test.each([
  ['M', ' ', 'git-modified', 1, 0], [' ', 'M', 'git-modified', 1, 0], ['A', ' ', 'git-added', 0, 1], ['?', '?', 'git-added', 0, 1],
  ['A', 'M', 'git-added', 1, 1], ['D', ' ', 'git-deleted', 0, 0], ['R', ' ', 'open', 0, 0], [' ', ' ', 'open', 0, 0],
] as const)('git codes %j %j mark a file %s', (index, working_dir, mark, modified, added) => {
  for (const root of ['/repo', '/']) {
    const at = (path: string) => (root === '/' ? `/${path}` : `${root}/${path}`);
    const status = createFileTreeStatusIndex({
      root, openPaths: [at('src/lib/a.ts')], gitFiles: [{ path: 'src/lib/a.ts', index, working_dir }, { path: 'src/lib/a.ts', index: 'X', working_dir: 'X' }],
    });
    const badge = modified + added > 0 ? { modified, added } : null;
    expect([status.getFileStatus(at('src/lib/a.ts')), status.getFolderBadge(at('src')), status.getFolderBadge(at('src/lib'))]).toEqual([mark, badge, badge]);
    expect([status.getFileStatus('/elsewhere/a.ts'), status.getFolderBadge(at('sr')), status.getFolderBadge(root)]).toEqual([null, null, null]);
  }
});

// What was known of a file, what is known now → whether it changed.
test.each([
  [{ size: 2, mtimeMs: 1 }, { size: 3, mtimeMs: 1 }, true],
  [{ size: 2, mtimeMs: 1 }, { size: 2, mtimeMs: 2 }, true],
  [{ size: 2, mtimeMs: 1 }, { size: 2 }, false],
  [{ size: 2 }, { size: 2, mtimeMs: 1 }, false],
  [{ size: 2, revision: 'a' }, { size: 2, revision: 'b' }, true],
  [{ size: 2, revision: 'a' }, { size: 2, revision: null }, false],
])('a file known as %j and now %j changed: %j', (before, now, changed) => {
  expect(didFileStatChange({ path: '/a', ...before }, { path: '/a', ...now })).toBe(changed);
});
