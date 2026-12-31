import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { registerRuntimeAPIs } from '../contexts/runtimeAPIRegistry';
import type { EditorAPI, RuntimeAPIs } from '../lib/api/types';
import { CONTEXT_SURFACES, sortContextSurfaces } from '../lib/surfaces/registry';
import { useUIStore } from './useUIStore';

beforeEach(() => {
  useUIStore.setState({ contextPanelByDirectory: {}, contextRailOrder: [] });
});

describe('useUIStore openContextSurface', () => {
  const directory = '/repo';

  test('opens a fresh singleton tab when none of that mode exists', () => {
    useUIStore.getState().openContextSurface(directory, 'git');

    const state = useUIStore.getState().contextPanelByDirectory[directory];
    expect(state?.isOpen).toBe(true);
    expect(state?.tabs.map((tab) => tab.mode)).toEqual(['git']);
  });

  test('activates the existing tab of the requested mode instead of duplicating it', () => {
    useUIStore.getState().openContextPanelTab(directory, { mode: 'git' });
    useUIStore.getState().openContextPanelTab(directory, { mode: 'file', targetPath: '/repo/a.ts' });

    useUIStore.getState().openContextSurface(directory, 'git');

    const state = useUIStore.getState().contextPanelByDirectory[directory];
    expect(state?.tabs.filter((tab) => tab.mode === 'git')).toHaveLength(1);
    expect(state?.activeTabId).toBe('git');
    expect(state?.isOpen).toBe(true);
  });

  test('toggles the panel closed when the requested mode is already active and open', () => {
    useUIStore.getState().openContextSurface(directory, 'git');
    useUIStore.getState().openContextSurface(directory, 'git');

    const state = useUIStore.getState().contextPanelByDirectory[directory];
    expect(state?.isOpen).toBe(false);
    expect(state?.tabs.map((tab) => tab.mode)).toEqual(['git']);
  });

  test('does nothing for content-driven modes without existing content', () => {
    useUIStore.getState().openContextSurface(directory, 'preview');

    expect(useUIStore.getState().contextPanelByDirectory[directory]).toBe(undefined);
  });

  test('opens an empty editor tab that a real file later replaces', () => {
    useUIStore.getState().openContextSurface(directory, 'file');

    let state = useUIStore.getState().contextPanelByDirectory[directory];
    expect(state?.isOpen).toBe(true);
    expect(state?.tabs.map((tab) => tab.mode)).toEqual(['file']);
    expect(state?.tabs[0]?.targetPath).toBe(null);

    useUIStore.getState().openContextFile(directory, '/repo/a.ts');

    state = useUIStore.getState().contextPanelByDirectory[directory];
    expect(state?.tabs.filter((tab) => tab.mode === 'file')).toHaveLength(1);
    expect(state?.tabs.find((tab) => tab.mode === 'file')?.targetPath).toBe('/repo/a.ts');
  });

  test('activates the most recently touched tab of a content-driven mode', () => {
    useUIStore.getState().openContextFile(directory, '/repo/a.ts');
    useUIStore.getState().openContextFile(directory, '/repo/b.ts');
    useUIStore.getState().openContextPanelTab(directory, { mode: 'terminal' });

    useUIStore.getState().openContextSurface(directory, 'file');

    const state = useUIStore.getState().contextPanelByDirectory[directory];
    const activeTab = state?.tabs.find((tab) => tab.id === state.activeTabId);
    expect(activeTab?.mode).toBe('file');
    expect(activeTab?.targetPath).toBe('/repo/b.ts');
  });
});

describe('useUIStore closeContextPanelTab surface stability', () => {
  const directory = '/repo';

  test('closing an active file tab activates another file tab, not another surface', () => {
    useUIStore.getState().openContextPanelTab(directory, { mode: 'terminal' });
    useUIStore.getState().openContextFile(directory, '/repo/a.ts');
    useUIStore.getState().openContextFile(directory, '/repo/b.ts');

    const stateBefore = useUIStore.getState().contextPanelByDirectory[directory];
    const activeTabId = stateBefore?.activeTabId as string;
    useUIStore.getState().closeContextPanelTab(directory, activeTabId);

    const state = useUIStore.getState().contextPanelByDirectory[directory];
    const activeTab = state?.tabs.find((tab) => tab.id === state.activeTabId);
    expect(activeTab?.mode).toBe('file');
    expect(activeTab?.targetPath).toBe('/repo/a.ts');
    expect(state?.isOpen).toBe(true);
  });

  test('closing the last tab of the active surface closes the panel', () => {
    useUIStore.getState().openContextPanelTab(directory, { mode: 'terminal' });
    useUIStore.getState().openContextFile(directory, '/repo/a.ts');

    const stateBefore = useUIStore.getState().contextPanelByDirectory[directory];
    useUIStore.getState().closeContextPanelTab(directory, stateBefore?.activeTabId as string);

    const state = useUIStore.getState().contextPanelByDirectory[directory];
    expect(state?.isOpen).toBe(false);
    expect(state?.tabs.map((tab) => tab.mode)).toEqual(['terminal']);
  });

  test('closing an inactive tab keeps the active tab untouched', () => {
    useUIStore.getState().openContextFile(directory, '/repo/a.ts');
    useUIStore.getState().openContextPanelTab(directory, { mode: 'terminal' });

    const state0 = useUIStore.getState().contextPanelByDirectory[directory];
    const fileTab = state0?.tabs.find((tab) => tab.mode === 'file');
    useUIStore.getState().closeContextPanelTab(directory, fileTab?.id as string);

    const state = useUIStore.getState().contextPanelByDirectory[directory];
    expect(state?.activeTabId).toBe('terminal');
    expect(state?.isOpen).toBe(true);
  });
});

describe('useUIStore shared panel width', () => {
  const directory = '/repo';

  test('setContextPanelWidth stores one clamped width for every surface', () => {
    useUIStore.getState().openContextPanelTab(directory, { mode: 'git' });
    useUIStore.getState().setContextPanelWidth(directory, 700);
    useUIStore.getState().setContextPanelWidth(directory, 100);

    const state = useUIStore.getState().contextPanelByDirectory[directory];
    expect(state?.width).toBe(380);
  });
});

describe('useUIStore openContextDiff', () => {
  const directory = '/repo';

  test('opens Git and selects the pending file instead of a Changes surface', () => {
    useUIStore.getState().openContextDiff(directory, 'src/app.ts', true);

    const state = useUIStore.getState();
    expect(state.contextPanelByDirectory[directory]?.tabs.map((tab) => tab.mode)).toEqual(['git']);
    expect(state.pendingDiffFile).toBe('src/app.ts');
    expect(state.pendingDiffStaged).toBe(true);
  });
});

describe('useUIStore openContextSurface extensions', () => {
  const directory = '/repo-extensions';

  test('toggles the extensions tab open and closed', () => {
    useUIStore.getState().openContextSurface(directory, 'extensions');

    let state = useUIStore.getState().contextPanelByDirectory[directory];
    expect(state?.isOpen).toBe(true);
    expect(state?.tabs.map((tab) => tab.mode)).toEqual(['extensions']);
    expect(state?.activeTabId).toBe('extensions');

    useUIStore.getState().openContextSurface(directory, 'extensions');
    state = useUIStore.getState().contextPanelByDirectory[directory];
    expect(state?.isOpen).toBe(false);
  });
});

describe('useUIStore contextRailOrder', () => {
  test('setContextRailOrder drops empty and duplicate ids', () => {
    useUIStore.getState().setContextRailOrder(['git', 'git', '', 'editor']);
    expect(useUIStore.getState().contextRailOrder).toEqual(['git', 'editor']);
  });

  test('sortContextSurfaces applies persisted order and appends missing surfaces', () => {
    const ordered = sortContextSurfaces(['browser', 'unknown-id', 'diff']);
    const ids = ordered.map((surface) => surface.id);

    expect(ids.slice(0, 2)).toEqual(['browser', 'context']);
    // Assert against the registry itself so this test cannot go stale when a
    // surface is added or removed.
    expect(new Set(ids)).toEqual(new Set(CONTEXT_SURFACES.map((surface) => surface.id)));
    expect(ids).toHaveLength(CONTEXT_SURFACES.length);
  });
});

describe('useUIStore browser pages', () => {
  const directory = '/repo';

  // A server page reports its address and title many times (history, title,
  // loading); repeats must not notify every subscriber or save the store.
  test('an update that changes nothing leaves the store untouched', () => {
    useUIStore.getState().openContextBrowser(directory, 'https://a.example');
    const pageId = useUIStore.getState().contextPanelByDirectory[directory]?.tabs[0]?.browser?.activePageId ?? '';
    useUIStore.getState().updateBrowserPage(directory, pageId, { url: 'https://a.example/', title: 'A' });

    let notifications = 0;
    let saves = 0;
    const storage = useUIStore.persist.getOptions().storage;
    if (!storage) throw new Error('ui-store has no persist storage');
    const setItem = storage.setItem;
    storage.setItem = (...args) => { saves += 1; return setItem(...args); };
    const unsubscribe = useUIStore.subscribe(() => { notifications += 1; });
    try {
      useUIStore.getState().updateBrowserPage(directory, pageId, { url: 'https://a.example/', title: 'A' });
      useUIStore.getState().updateBrowserPage(directory, 'missing', { url: 'https://b.example/' });
      useUIStore.getState().activateBrowserPage(directory, pageId);
      useUIStore.getState().updateBrowserPage('/elsewhere', pageId, { url: 'https://b.example/' });
      expect({ notifications, saves }).toEqual({ notifications: 0, saves: 0 });

      useUIStore.getState().updateBrowserPage(directory, pageId, { url: 'https://a.example/#next', title: 'A' });
      expect({ notifications, saves }).toEqual({ notifications: 1, saves: 1 });
    } finally {
      unsubscribe();
      storage.setItem = setItem;
    }
  });
});

test('a sidebar closed by a narrow window is saved as open', () => {
  const saved = () => useUIStore.persist.getOptions().partialize?.(useUIStore.getState()) as { isSidebarOpen: boolean };
  useUIStore.setState({ isSidebarOpen: false, sidebarWaitsForRoom: true });
  expect(saved().isSidebarOpen).toBe(true);
  useUIStore.setState({ sidebarWaitsForRoom: false });
  expect(saved().isSidebarOpen).toBe(false);
});

describe('inside an editor', () => {
  const asked: unknown[][] = [];
  const editor = Object.fromEntries((['openFile', 'openDiff', 'openUrl', 'openSettings'] as const)
    .map((name) => [name, (...args: unknown[]) => asked.push([name, ...args])])) as unknown as EditorAPI;
  beforeEach(() => {
    asked.length = 0;
    registerRuntimeAPIs({ editor } as RuntimeAPIs);
  });
  afterEach(() => registerRuntimeAPIs(null));

  test('files, changes, pages and settings open there, and the panel stays closed', () => {
    const ui = useUIStore.getState();
    ui.openContextFile('/repo', '/repo/a.ts');
    ui.openContextFileAtLine('/repo', '/repo/a.ts', 4);
    ui.openContextDiff('/repo', 'src/b.ts');
    ui.openContextPreview('/repo', 'http://localhost:5173');
    ui.openContextBrowser('/repo', 'https://example.com');
    ui.openContextBrowser('/repo');
    ui.setSettingsPage('providers');
    ui.setSettingsDialogOpen(true);
    expect(asked).toEqual([
      ['openFile', '/repo/a.ts'],
      ['openFile', '/repo/a.ts', 4, 1],
      ['openDiff', '/repo/src/b.ts'],
      ['openUrl', 'http://localhost:5173'],
      ['openUrl', 'https://example.com'],
      ['openSettings', 'providers'],
    ]);
    expect([useUIStore.getState().contextPanelByDirectory, useUIStore.getState().isSettingsDialogOpen]).toEqual([{}, false]);
  });

  test('what the chat itself owns still opens beside it', () => {
    useUIStore.getState().openContextPanelTab('/repo', { mode: 'extension-panel', targetPath: 'subagents' });
    expect(useUIStore.getState().contextPanelByDirectory['/repo']?.isOpen).toBe(true);
  });
});
