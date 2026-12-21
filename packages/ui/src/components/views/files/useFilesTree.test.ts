import { beforeEach, expect, spyOn, test } from 'bun:test';
import { mountHook, settle } from '@/test-kit/page';
import { areFileNodesEqual, shouldEnableFilesTree, useFilesTree } from './useFilesTree';

type Entry = { name: string; path: string; isDirectory: boolean; size?: number };
type Props = Parameters<typeof useFilesTree>[0];

const root = '/project';
let folders: Record<string, Entry[]>;
let listed: string[];
let gate: Promise<void> | undefined;
let tick: (() => void) | undefined;

const file = (name: string, size = 1): Entry => ({ name, path: '', isDirectory: false, size });

spyOn(window, 'setInterval').mockImplementation(((run: () => void, ms: number) => {
  if (ms === 8000) tick = run;
  return 1;
}) as unknown as typeof setInterval);
spyOn(window, 'clearInterval').mockImplementation(() => { tick = undefined; });

beforeEach(() => {
  folders = { [root]: [file('a.ts')] };
  listed = [];
  gate = tick = undefined;
});

const open = (props: Partial<Props> = {}, strict = false) => mountHook(useFilesTree, {
  files: {
    listDirectory: async (directory: string) => {
      listed.push(directory);
      const entries = folders[directory];
      await gate;
      if (!entries) throw new Error('Directory not found');
      if (entries.length === 0) throw new Error('boom');
      return { directory, entries };
    },
  } as unknown as Props['files'],
  root, expandedPaths: [], chrome: 'desktop', showGitignored: true, removeExpandedPathsByPrefix: () => {},
  ...props,
}, { strict });

const names = (tree: Awaited<ReturnType<typeof open>>, directory = root) =>
  tree.current.childrenByDir[directory]?.map((node) => node.name);

/** Everything asked for since the last call. */
const asked = () => listed.splice(0);

const hold = () => {
  let release!: () => void;
  gate = new Promise((resolve) => { release = resolve; });
  return () => settle(release);
};

const switchServer = (runtimeKey: string) => settle(() => {
  window.dispatchEvent(new CustomEvent('pichamber:runtime-endpoint-changed', {
    detail: { apiBaseUrl: `https://${runtimeKey}.example`, runtimeKey, previousApiBaseUrl: '', previousRuntimeKey: '' },
  }));
});

test('only surfaces that show a tree load one, once, when they are first seen', async () => {
  expect([
    shouldEnableFilesTree('mobile', 'editor-only'), shouldEnableFilesTree('mobile', 'full'),
    shouldEnableFilesTree('desktop', 'full'), shouldEnableFilesTree('desktop', 'editor-only'),
  ]).toEqual([true, true, true, false]);

  const tree = await open({ enabled: false, visible: false });
  await tree.rerender({ enabled: true });
  await settle(() => tree.current.refreshDirectory(''));
  expect(names(tree)).toEqual(['a.ts']);
  asked();
  await tree.rerender({ visible: true });
  await tree.rerender();
  expect(asked()).toEqual([]);

  const strict = await open({}, true);
  await settle();
  expect(names(strict)).toEqual(['a.ts']);
});

test('lists folders first with usable paths, and hides what the setting hides', async () => {
  folders['/'] = [file('.git'), file('node_modules'), { ...file('z.TS'), path: 'z.TS' }, { ...file('bin'), isDirectory: true }, { ...file('/x'), name: 'x', path: '/x' }];
  const tree = await open({ root: '/', showGitignored: false });
  await settle();
  expect(tree.current.childrenByDir['/']?.map(({ path, type, extension }) => [path, type, extension])).toEqual([
    ['/bin', 'directory', undefined], ['/x', 'file', undefined], ['/z.TS', 'file', 'ts'],
  ]);
});

test('expanded folders refresh every eight seconds while seen, never twice at once', async () => {
  const expandedPaths = ['/project/a', '/project/b'];
  for (const path of expandedPaths) folders[path] = [file('x.ts')];
  const tree = await open({ expandedPaths });
  await settle();
  expect(asked()).toEqual([root]);

  const release = hold();
  await settle(() => tick?.());
  await settle(() => tick?.());
  expect(asked()).toEqual(expandedPaths);
  await release();
  expect(names(tree, '/project/b')).toEqual(['x.ts']);

  await tree.rerender({ visible: false });
  expect(tick).toBeUndefined();
  await tree.rerender({ visible: true });
  await settle();
  expect(asked()).toEqual(expandedPaths);
  await settle(() => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(asked()).toEqual(expandedPaths);
});

test('two callers share one load; a refresh keeps rows that did not change', async () => {
  folders['/project/a'] = [file('x.ts')];
  const tree = await open();
  await settle();
  asked();
  const release = hold();
  const both = [tree.current.loadDirectory('/project/a'), tree.current.loadDirectory('/project/a/')];
  await release();
  await Promise.all(both);
  expect(asked()).toEqual(['/project/a']);

  const before = tree.current.childrenByDir[root];
  await settle(() => tree.current.refreshDirectory(root));
  expect(tree.current.childrenByDir[root]).toBe(before!);
  folders[root] = [file('a.ts', 9)];
  await settle(() => tree.current.refreshDirectory(root));
  expect(tree.current.childrenByDir[root]?.[0]?.size).toBe(9);
  await settle(() => tree.current.refreshRoot());
  expect(tree.current.childrenByDir).toEqual({ [root]: tree.current.childrenByDir[root]! });
});

test.each(['name', 'path', 'type', 'extension', 'relativePath', 'size'])('a change of %s redraws a row', (field) => {
  const node = { name: 'a', path: '/a', type: 'file' as const };
  expect(areFileNodesEqual([node], [{ ...node }])).toBe(true);
  expect(areFileNodesEqual([node], [{ ...node, [field]: 'other' }])).toBe(false);
  expect(areFileNodesEqual([node], [node, node])).toBe(false);
});

test('another server gets its own tree; an answer from the old one, or after closing, is dropped', async () => {
  const tree = await open();
  await settle();
  asked();
  let release = hold();
  folders[root] = [file('old.ts')];
  const stale = tree.current.refreshDirectory(root);
  folders[root] = [file('new.ts')];
  await switchServer(`other-${Date.now()}`);
  await release();
  await stale;
  expect([asked(), names(tree)]).toEqual([[root, root], ['new.ts']]);

  release = hold();
  const closing = tree.current.refreshDirectory(root);
  const { renders } = tree;
  await tree.unmount();
  await release();
  await closing;
  expect(tree.renders).toBe(renders);
});

test('a folder that fails says so and leaves the rest; one that is gone is folded away', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => {});
  const removed: string[][] = [];
  folders['/project/a'] = [];
  const tree = await open({ removeExpandedPathsByPrefix: (...call: string[]) => { removed.push(call); } });
  await settle(() => tree.current.loadDirectory('/project/a'));
  expect(tree.current.loadErrorsByDir).toEqual({ '/project/a': 'boom' });
  await settle(() => tree.current.loadDirectory('/project/gone'));
  expect(removed).toEqual([[root, '/project/gone']]);
  expect(names(tree)).toEqual(['a.ts']);

  folders['/project/a'] = [file('x.ts')];
  await settle(() => tree.current.loadDirectory('/project/a'));
  expect(tree.current.loadErrorsByDir).toEqual({});
  log.mockRestore();
});
