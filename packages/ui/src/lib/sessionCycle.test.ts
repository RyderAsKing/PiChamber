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
  shouldYieldSessionStepKey,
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
});

const withUserAgent = (userAgent: string, run: () => void) => {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent }, configurable: true });
  try {
    run();
  } finally {
    if (prev) Object.defineProperty(globalThis, 'navigator', prev);
    else delete (globalThis as Record<string, unknown>).navigator;
  }
};

const makeKeyEvent = (
  target: EventTarget | null,
  init: Partial<KeyboardEvent> = {},
): KeyboardEvent =>
  ({
    key: 'ArrowDown',
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    defaultPrevented: false,
    target,
    ...init,
  }) as KeyboardEvent;

describe('shouldYieldSessionStepKey', () => {
  test('yields on defaultPrevented, terminal, dialogs, blocking overlays, select, and editable file CodeMirror editors', () => {
    const plain = document.createElement('div');
    expect(shouldYieldSessionStepKey(makeKeyEvent(plain))).toBe(false);
    expect(shouldYieldSessionStepKey(makeKeyEvent(plain, { defaultPrevented: true }))).toBe(true);

    const terminal = document.createElement('div');
    terminal.setAttribute('data-terminal-owner', 'dock');
    const termChild = document.createElement('textarea');
    terminal.appendChild(termChild);
    document.body.appendChild(terminal);
    expect(shouldYieldSessionStepKey(makeKeyEvent(termChild))).toBe(true);
    terminal.remove();

    const fileEditor = document.createElement('div');
    fileEditor.className = 'cm-editor';
    const cmContent = document.createElement('div');
    cmContent.className = 'cm-content';
    cmContent.setAttribute('contenteditable', 'true');
    fileEditor.appendChild(cmContent);
    expect(shouldYieldSessionStepKey(makeKeyEvent(cmContent))).toBe(true);

    cmContent.setAttribute('contenteditable', 'false');
    expect(shouldYieldSessionStepKey(makeKeyEvent(cmContent))).toBe(false);

    const select = document.createElement('select');
    expect(shouldYieldSessionStepKey(makeKeyEvent(select))).toBe(true);

    useUIStore.setState({ isCommandPaletteOpen: true });
    expect(shouldYieldSessionStepKey(makeKeyEvent(plain))).toBe(true);
  });

  test('macOS Option+Up/Down yields inside multi-line composer or textarea, allows single-line, and never blocks custom non-Option bindings', () => {
    const host = document.createElement('div');
    host.setAttribute('data-chat-input', 'true');
    const content = document.createElement('div');
    content.className = 'cm-content';
    content.setAttribute('contenteditable', 'true');
    const line1 = document.createElement('div');
    line1.className = 'cm-line';
    line1.textContent = 'first line';
    content.appendChild(line1);
    host.appendChild(content);

    withUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', () => {
      expect(shouldYieldSessionStepKey(makeKeyEvent(content))).toBe(false);

      const line2 = document.createElement('div');
      line2.className = 'cm-line';
      line2.textContent = 'second line';
      content.appendChild(line2);
      expect(shouldYieldSessionStepKey(makeKeyEvent(content))).toBe(true);

      // Rebound shortcut (e.g. Ctrl+Alt+Down) is not Option+Down and stays active.
      expect(shouldYieldSessionStepKey(makeKeyEvent(content, { ctrlKey: true }))).toBe(false);

      const textarea = document.createElement('textarea');
      textarea.value = 'single line';
      expect(shouldYieldSessionStepKey(makeKeyEvent(textarea))).toBe(false);
      textarea.value = 'line 1\nline 2';
      expect(shouldYieldSessionStepKey(makeKeyEvent(textarea))).toBe(true);
    });

    // Non-macOS does not yield Option+Up/Down in multi-line composer.
    withUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', () => {
      expect(shouldYieldSessionStepKey(makeKeyEvent(content))).toBe(false);
    });
  });
});
