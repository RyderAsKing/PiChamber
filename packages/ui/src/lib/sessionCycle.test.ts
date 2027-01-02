import '@/test-kit/page';
import { FakePi } from '@/sync/__tests__/fake-pi';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { getPiSessionStore } from '@/apps/pi-session-store';
import {
  COLLAPSED_FOLDERS_STORAGE_KEY,
  EXPANDED_SHELVES_STORAGE_KEY,
  writeStored,
} from '@/components/session/sidebar/sidebarStorage';
import { writeFolderFilter } from '@/components/session/sidebar/sidebarFolderFilter';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useSessionPinnedStore } from '@/stores/useSessionPinnedStore';
import { useSessionShelfStore } from '@/stores/useSessionShelfStore';
import { useSidebarSpaceStore } from '@/stores/useSidebarSpaceStore';
import { useUIStore } from '@/stores/useUIStore';
import { useWorktreeStore } from '@/stores/useWorktreeStore';
import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';
import { observeSessionActivityEvent, resetSessionOrdering } from '@/sync/session-ordering';
import { useSessionUIStore } from '@/sync/session-ui-store';
import {
  cycleSidebarSession,
  listVisibleSidebarSessions,
  setActiveSidebarSearchQuery,
} from './sessionCycle';

const initialStores = [
  useUIStore,
  useSessionUIStore,
  useProjectsStore,
  useDirectoryStore,
  useSessionPinnedStore,
  useSessionShelfStore,
  useSidebarSpaceStore,
  useWorktreeStore,
].map((store) => [store, store.getState()] as const);

let pi: FakePi;
const NOW = Date.UTC(2027, 0, 1, 18, 0, 0);

const clearSidebarStorage = () => {
  const storage = getDeferredSafeStorage();
  storage.removeItem(COLLAPSED_FOLDERS_STORAGE_KEY);
  storage.removeItem(EXPANDED_SHELVES_STORAGE_KEY);
  writeFolderFilter([]);
  localStorage.clear();
};

beforeEach(() => {
  pi = new FakePi();
  clearSidebarStorage();
  setActiveSidebarSearchQuery('');
  resetSessionOrdering();
  getPiSessionStore().clear();
  for (const [store, state] of initialStores) {
    (store.setState as (next: unknown, replace: true) => void)(state, true);
  }
  useDirectoryStore.setState({ currentDirectory: '/work/alpha', homeDirectory: '/home/me' });
  useProjectsStore.setState({
    projects: [
      { id: 'alpha', path: '/work/alpha', label: 'Alpha' },
      { id: 'beta', path: '/work/beta', label: 'Beta' },
    ],
    activeProjectId: 'alpha',
  });
});

afterEach(() => {
  setActiveSidebarSearchQuery('');
  clearSidebarStorage();
  pi.dispose();
});

const seedCatalog = async () => {
  pi.add('a1', { title: 'Alpha oldest', directory: '/work/alpha', createdAt: NOW - 40_000, updatedAt: NOW - 40_000 });
  pi.add('a2', { title: 'Alpha newest', directory: '/work/alpha', createdAt: NOW - 10_000, updatedAt: NOW - 10_000 });
  pi.add('a-snoozed', { title: 'Alpha snoozed', directory: '/work/alpha', createdAt: NOW - 5_000, updatedAt: NOW - 5_000 });
  pi.add('a-archived', { title: 'Alpha archived', directory: '/work/alpha', createdAt: NOW - 2_000, updatedAt: NOW - 2_000, archived: true, timeArchived: NOW - 1_000 });
  pi.add('b1', { title: 'Beta session', directory: '/work/beta', createdAt: NOW - 20_000, updatedAt: NOW - 20_000 });
  pi.add('b2', { title: 'Beta newer', directory: '/work/beta', createdAt: NOW - 15_000, updatedAt: NOW - 15_000 });
  await getPiSessionStore().start({ directory: '/work/alpha', sessionId: 'a2' });
  await getPiSessionStore().refreshAllDirectoryCatalogs(['/work/alpha', '/work/beta']);
  useSessionShelfStore.setState({
    entries: { 'a-snoozed': { snoozedUntil: NOW + 3_600_000 } },
  });
};

const ids = (options?: Parameters<typeof listVisibleSidebarSessions>[0]) =>
  listVisibleSidebarSessions({ now: NOW, ...options }).map((session) => session.id);

describe('listVisibleSidebarSessions & cycleSidebarSession', () => {
  test('workspace mode scopes to the picked folder, skips collapsed archived shelf, and includes it when expanded', async () => {
    await seedCatalog();
    useUIStore.setState({ sidebarViewMode: 'workspace' });
    useSidebarSpaceStore.getState().selectSpace('alpha');

    expect(ids()).toEqual(['a-snoozed', 'a2', 'a1']);

    writeStored(EXPANDED_SHELVES_STORAGE_KEY, ['archived']);
    expect(ids()).toEqual(['a-snoozed', 'a2', 'a1', 'a-archived']);

    useSidebarSpaceStore.getState().clearSpaceSelection();
    writeStored(EXPANDED_SHELVES_STORAGE_KEY, []);
    expect(ids()).toEqual(['a-snoozed', 'a2', 'b2', 'b1', 'a1']);
  });

  test('threads mode orders Pinned -> Working -> Recent, skips collapsed shelves, and follows expanded shelves', async () => {
    await seedCatalog();
    useUIStore.setState({ sidebarViewMode: 'threads' });
    useSessionPinnedStore.getState().toggle({ directory: '/work/alpha', sessionId: 'a1' });
    await pi.emit('session.lifecycle', 'b1', { state: 'busy' });

    expect(ids()).toEqual(['a1', 'b1', 'a2', 'b2']);

    writeStored(EXPANDED_SHELVES_STORAGE_KEY, ['snoozed']);
    expect(ids()).toEqual(['a1', 'b1', 'a2', 'b2', 'a-snoozed']);

    writeStored(EXPANDED_SHELVES_STORAGE_KEY, ['snoozed', 'archived']);
    expect(ids()).toEqual(['a1', 'b1', 'a2', 'b2', 'a-snoozed', 'a-archived']);
  });

  test('folder mode respects collapsed folders, folder filter, and active search (which expands collapsed folders)', async () => {
    await seedCatalog();
    useUIStore.setState({ sidebarViewMode: 'folder' });
    useSessionPinnedStore.getState().toggle({ directory: '/work/beta', sessionId: 'b1' });
    writeStored(COLLAPSED_FOLDERS_STORAGE_KEY, ['beta']);

    // Pinned b1 stays visible above folders; collapsed beta hides b2; collapsed Snoozed/Archived stay hidden.
    expect(ids()).toEqual(['b1', 'a2', 'a1']);

    // Expanding beta brings b2 into folder order.
    writeStored(COLLAPSED_FOLDERS_STORAGE_KEY, []);
    expect(ids()).toEqual(['b1', 'a2', 'a1', 'b2']);

    // Folder filter narrows strictly to beta.
    writeFolderFilter(['beta']);
    expect(ids()).toEqual(['b1', 'b2']);
    writeFolderFilter([]);

    // Active search expands collapsed folders and includes archived/snoozed matches inline.
    writeStored(COLLAPSED_FOLDERS_STORAGE_KEY, ['alpha', 'beta']);
    setActiveSidebarSearchQuery('beta');
    expect(ids()).toEqual(['b1', 'b2']);
  });

  test('timeline mode includes archived sessions inline in recency bucket order', async () => {
    await seedCatalog();
    useUIStore.setState({ sidebarViewMode: 'timeline' });
    useSessionPinnedStore.getState().toggle({ directory: '/work/alpha', sessionId: 'a1' });

    expect(ids()).toEqual(['a1', 'a-archived', 'a-snoozed', 'a2', 'b2', 'b1']);
  });

  test('uses live ordering ranks even while the sidebar is hidden and respects one-folder VS Code scope', async () => {
    await seedCatalog();
    useUIStore.setState({ sidebarViewMode: 'workspace', isSidebarOpen: false });
    useSidebarSpaceStore.getState().selectSpace('alpha');

    // Promoting a1 via live activity moves it ahead of a2 even when sidebar is closed.
    observeSessionActivityEvent('a1', 'active');
    expect(ids()).toEqual(['a1', 'a-snoozed', 'a2']);

    // VS Code one-folder scope switches workspace -> threads and isolates alpha.
    expect(ids({ projectId: 'alpha' })).toEqual(['a2', 'a1']);
  });

  test('cycleSidebarSession wraps forward/backward, steps from draft, and closes ArchiveView', async () => {
    await seedCatalog();
    useUIStore.setState({ sidebarViewMode: 'threads', isArchivePageOpen: true });
    useSessionUIStore.setState({ currentSessionId: null, currentSessionDirectory: null });

    expect(cycleSidebarSession(1, { now: NOW })).toBe(true);
    expect(useSessionUIStore.getState().currentSessionId).toBe('a2');
    expect(useUIStore.getState().isArchivePageOpen).toBe(false);

    expect(cycleSidebarSession(1, { now: NOW })).toBe(true);
    expect(useSessionUIStore.getState().currentSessionId).toBe('b2');

    expect(cycleSidebarSession(-1, { now: NOW })).toBe(true);
    expect(useSessionUIStore.getState().currentSessionId).toBe('a2');

    // Wraps from first to last going backward.
    expect(cycleSidebarSession(-1, { now: NOW })).toBe(true);
    expect(useSessionUIStore.getState().currentSessionId).toBe('a1');
  });

  test('single-session list steps from a draft or out-of-filter session and stays a no-op once on that session', async () => {
    pi.add('only-1', { title: 'Only session', directory: '/work/alpha', createdAt: NOW - 10_000, updatedAt: NOW - 10_000 });
    await getPiSessionStore().start({ directory: '/work/alpha', sessionId: 'only-1' });
    await getPiSessionStore().refreshAllDirectoryCatalogs(['/work/alpha', '/work/beta']);
    useUIStore.setState({ sidebarViewMode: 'threads' });

    // From a draft, stepping enters the sole visible session.
    useSessionUIStore.setState({ currentSessionId: null, currentSessionDirectory: null });
    expect(cycleSidebarSession(1, { now: NOW })).toBe(true);
    expect(useSessionUIStore.getState().currentSessionId).toBe('only-1');

    // Repeating while already on the sole visible session is a no-op.
    expect(cycleSidebarSession(1, { now: NOW })).toBe(false);
    expect(cycleSidebarSession(-1, { now: NOW })).toBe(false);
  });

  test('applies default sidebar page caps for workspace folders (5) and archived shelf (10 + active session) when unmounted', async () => {
    for (let index = 1; index <= 6; index += 1) {
      pi.add(`w-${index}`, { title: `Task ${index}`, directory: '/work/alpha', createdAt: NOW - index * 10_000, updatedAt: NOW - index * 10_000 });
    }
    for (let index = 1; index <= 12; index += 1) {
      pi.add(`ar-${index}`, {
        title: `Archived ${index}`,
        directory: '/work/alpha',
        createdAt: NOW - (100 + index) * 10_000,
        updatedAt: NOW - (100 + index) * 10_000,
        archived: true,
        timeArchived: NOW - index * 10_000,
      });
    }
    await getPiSessionStore().start({ directory: '/work/alpha', sessionId: 'w-1' });
    await getPiSessionStore().refreshAllDirectoryCatalogs(['/work/alpha', '/work/beta']);

    useUIStore.setState({ sidebarViewMode: 'workspace' });
    useSidebarSpaceStore.getState().selectSpace('alpha');
    expect(ids()).toEqual(['w-1', 'w-2', 'w-3', 'w-4', 'w-5']);

    // Searching in a picked workspace folder disables paging and reveals all matches.
    setActiveSidebarSearchQuery('task');
    expect(ids()).toEqual(['w-1', 'w-2', 'w-3', 'w-4', 'w-5', 'w-6']);
    setActiveSidebarSearchQuery('');

    // Expanded archived shelf caps at 10 while preserving the currently open archived session past the page.
    writeStored(EXPANDED_SHELVES_STORAGE_KEY, ['archived']);
    useSessionUIStore.setState({ currentSessionId: 'ar-12', currentSessionDirectory: '/work/alpha' });
    const withArchived = ids();
    expect(withArchived).toEqual([
      'w-1', 'w-2', 'w-3', 'w-4', 'w-5',
      'ar-1', 'ar-2', 'ar-3', 'ar-4', 'ar-5', 'ar-6', 'ar-7', 'ar-8', 'ar-9', 'ar-10', 'ar-12',
    ]);
  });
});
