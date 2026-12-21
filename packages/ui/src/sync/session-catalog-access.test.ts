import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { getPiSessionStore } from '@/apps/pi-session-store';
import { getRuntimeKey, switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useWorktreeStore } from '@/stores/useWorktreeStore';
import { loadSessionCatalog } from '@/sync/session-catalog-access';

import { FakePi, settle } from './__tests__/fake-pi';

// Cleanup deletes sessions based on this result, so "complete" must mean that
// every folder was really listed, on this server.

let pi: FakePi;
const reset = () => {
  getPiSessionStore().clear();
  useProjectsStore.setState({ projects: [], activeProjectId: null, manualProjectOrder: [] });
  useWorktreeStore.setState({ projects: new Map() });
  useDirectoryStore.setState({ homeDirectory: '' });
};
beforeEach(() => {
  pi = new FakePi();
  reset();
});
afterEach(() => {
  reset();
  pi.dispose();
});

const load = async (directories?: string[]) => {
  const result = await loadSessionCatalog(directories);
  return {
    complete: result.complete,
    stale: result.stale,
    ready: [...result.readyDirectories],
    failed: [...result.failedDirectories],
    sessions: [...result.catalog.byId.keys()],
  };
};

test('lists only folders not listed before, and keeps folders that differ in case apart', async () => {
  pi.add('lower', { directory: '/a' });
  pi.add('upper', { directory: '/A' });
  const loaded = { complete: true, stale: false, ready: ['/A', '/a'], failed: [], sessions: ['upper', 'lower'] };
  expect(await load(['/a', '/A'])).toEqual(loaded);
  expect(await load(['/a', '/A'])).toEqual(loaded);
  expect(await load(['/a', '/A', '/empty'])).toEqual({ ...loaded, ready: ['/A', '/a', '/empty'] });
  expect(pi.requests).toEqual(['listSessions:/A', 'listSessions:/a', 'listSessions:/empty']);
});

test('a folder that fails makes the result incomplete but keeps the others', async () => {
  pi.add('s1', { directory: '/a' });
  pi.fail('listSessions:/b', new Error('boom'));
  expect(await load(['/a', '/b'])).toEqual({
    complete: false, stale: false, ready: ['/a'], failed: ['/b'], sessions: ['s1'],
  });
});

test('a refresh that breaks altogether lists nothing as ready', async () => {
  const store = getPiSessionStore();
  const { refreshAllDirectoryCatalogs } = store;
  store.refreshAllDirectoryCatalogs = async () => { throw new Error('broken'); };
  try {
    expect(await load(['/a'])).toMatchObject({ complete: false, ready: [] });
  } finally {
    store.refreshAllDirectoryCatalogs = refreshAllDirectoryCatalogs;
  }
});

test('asking for no folders is complete, but finding none to ask for is not', async () => {
  const nothing = { stale: false, ready: [], failed: [], sessions: [] };
  expect(await load([])).toEqual({ ...nothing, complete: true });
  expect(await load()).toEqual({ ...nothing, complete: false });
  expect(pi.requests).toEqual([]);
});

test('two callers wanting the same folders share one listing', async () => {
  pi.add('s1', { directory: '/a' });
  const answer = pi.hold('listSessions:/a');
  const both = [load(['/a']), load(['/a'])];
  await settle();
  await answer.release();
  for (const result of await Promise.all(both)) expect(result).toMatchObject({ complete: true, sessions: ['s1'] });
  expect(pi.requests).toEqual(['listSessions:/a']);
});

test('by default covers projects, the folder in focus, home, and folders that still hold sessions', async () => {
  pi.add('orphan', { directory: '/removed-worktree' });
  const store = getPiSessionStore();
  await store.start({ directory: '/focused' });
  await store.refreshDirectoryCatalog('/removed-worktree');
  // A failed listing leaves the rows but needs listing again, as rows from the startup cache do.
  pi.fail('listSessions:/removed-worktree', new Error('offline'), true);
  await store.refreshDirectoryCatalog('/removed-worktree');
  useProjectsStore.setState({ projects: [{ id: 'p1', path: '/project', label: 'Project' }], activeProjectId: 'p1' });
  useDirectoryStore.setState({ homeDirectory: '/home/tester' });
  expect(await load()).toMatchObject({
    complete: true,
    ready: ['/focused', '/home/tester', '/project', '/removed-worktree'],
    sessions: ['orphan'],
  });
});

describe('a result is stale, and so authorizes nothing, when during the listing', () => {
  for (const [situation, change] of [
    ['the app moved to another server', () => {
      switchRuntimeEndpoint({ apiBaseUrl: 'http://other.test' });
      getPiSessionStore().clear();
    }],
    ['the same server was reset', () => getPiSessionStore().clear()],
  ] as const) {
    test(situation, async () => {
      const runtimeKey = getRuntimeKey();
      const answer = pi.hold('listSessions:/a');
      const loading = loadSessionCatalog(['/a']);
      await settle();
      try {
        change();
        await answer.release();
        expect(await loading).toMatchObject({ runtimeKey, stale: true, complete: false });
      } finally {
        switchRuntimeEndpoint({ apiBaseUrl: 'http://localhost:0', runtimeKey });
      }
    });
  }
});
