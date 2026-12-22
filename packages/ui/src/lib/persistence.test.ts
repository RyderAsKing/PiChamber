import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { holdWaitsFrom, pass } from '@/test-kit/clock';
import { deferred, setGlobal, settle } from '@/test-kit/page';
import type { RuntimeAPIs } from '@/lib/api/types';
import { registerRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { fetchPiChamberDefaults } from '@/stores/config/defaults';
import { useMessageQueueStore } from '@/stores/messageQueueStore';
import { useUIStore } from '@/stores/useUIStore';
import type { DesktopSettings } from './desktop';
import {
  applyPersistedHomeDirectoryToWindow,
  buildDraftStarterMigrationPatch,
  getRuntimeSettingsMirrorStorageKey,
  getSettingsSaveState,
  invalidateSettingsCache,
  loadSharedSettingsDocument,
  refreshDesktopSettings,
  subscribeToSettingsSaveState,
  syncDesktopSettings,
  updateDesktopSettings,
} from './persistence';
import { sanitizeWebSettings } from './persistence/settingsFields';
import { createProjectIdFromPath } from './projectId';
import { switchRuntimeEndpoint } from './runtime-switch';
import { startSettingsSync } from './settingsSync';

type Doc = Record<string, unknown>;
type Method = 'GET' | 'PUT';

// Saves wait 200 ms for more changes; the clock is moved by hand.
holdWaitsFrom(200);

/** Settings servers by address. Each keeps one document, merged as the real one does. */
const servers = new Map<string, { respond: (method: Method, body: string) => Promise<Response> }>();

const server = (saved: Doc = {}, key = `server-${servers.size}`) => {
  const url = `https://${key}.test`;
  const gates: Partial<Record<Method, Promise<void>>> = {};
  const it = {
    key,
    // Marked as migrated, so that reading it writes nothing back.
    saved: { draftStartersScheduleTaskAdded: true, autoSaveEnabled: true, ...saved } as Doc,
    gets: 0,
    puts: [] as Doc[],
    down: null as Method | null,
    /** What a save answers with, when not the whole document. */
    answer: undefined as unknown,
    open: () => switchRuntimeEndpoint({ apiBaseUrl: url, runtimeKey: key }),
    /** Keeps answers back until the returned function is called. The document is read or changed at once. */
    hold: (method: Method) => {
      const gate = deferred();
      gates[method] = gate.promise;
      return () => settle(() => {
        delete gates[method];
        gate.resolve();
      });
    },
    respond: async (method: Method, body: string) => {
      if (method === 'GET') it.gets += 1;
      else it.puts.push(JSON.parse(body) as Doc);
      const down = it.down === method;
      if (method === 'PUT' && !down) it.saved = { ...it.saved, ...(JSON.parse(body) as Doc) };
      const answer = JSON.stringify(method === 'PUT' && it.answer !== undefined ? it.answer : it.saved);
      await gates[method];
      return down ? new Response(null, { status: 500 }) : new Response(answer);
    },
  };
  servers.set(new URL(url).host, it);
  it.open();
  return it;
};

setGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.pathname !== '/api/pi/ui-settings') return new Response(null, { status: 404 });
  return servers.get(url.host)!.respond((init?.method ?? 'GET') as Method, String(init?.body));
});

const ui = () => useUIStore.getState() as unknown as Doc;
const byDefault = useUIStore.getInitialState() as unknown as Doc;
const sync = () => settle(syncDesktopSettings);
const refresh = () => settle(refreshDesktopSettings);
const change = (changes: Doc, options?: { immediate?: boolean }) => {
  const it = { done: false };
  void updateDesktopSettings(changes as Partial<DesktopSettings>, options).then(() => { it.done = true; });
  return it;
};
const mirror = (key: string) => JSON.parse(localStorage.getItem(getRuntimeSettingsMirrorStorageKey(key)) ?? 'null');
const model = (modelID: string, providerID = 'acme') => ({ providerID, modelID });

/** A server whose settings this client has read. */
const read = async (saved: Doc = {}, key?: string) => {
  const it = server(saved, key);
  await sync();
  it.gets = 0;
  return it;
};

const warn = console.warn;
beforeEach(() => {
  console.warn = () => undefined;
  localStorage.clear();
  registerRuntimeAPIs(null);
  useUIStore.setState(useUIStore.getInitialState());
  useMessageQueueStore.setState({ followUpBehavior: 'queue' });
});
afterEach(async () => {
  await pass(10_000);
  console.warn = warn;
});

describe('each setting', () => {
  // Name, a saved value, and a value no server should send. A change in the UI store is the save.
  const settings: Array<[name: string, value: unknown, unusable: unknown]> = [
    ['autoDeleteEnabled', true, 'yes'],
    ['autoSaveEnabled', false, 0],
    ['autoDeleteAfterDays', 14, '14'],
    ['sessionRetentionAction', 'delete', 'burn'],
    ['showDeletionDialog', false, null],
    ['nativeNotificationsEnabled', true, 'on'],
    ['notificationMode', 'always', 'never'],
    ['notifyOnCompletion', false, 1],
    ['notifyOnError', false, 1],
    ['notifyOnInputNeeded', false, 'yes'],
    ['timeFormatPreference', '24h', '25h'],
    ['weekStartPreference', 'monday', 'friday'],
    ['sidebarViewMode', 'timeline', 'grid'],
    ['sidebarViewMode', 'folder', 123],
    ['sessionAutoArchiveAfterDays', 365, 366],
    ['sessionAutoArchiveAfterDays', 1, 2.5],
    ['sessionAutoDeleteAfterDays', 30, -1],
    ['sessionAutoDeleteAfterDays', 7, '7'],
    ['expandedEditorToolbar', true, 'yes'],
    ['wrapLinesByDefault', false, 'no'],
    ['draftStartersVisible', false, 'no'],
    ['draftWallpaper', 'dither', 'lava'],
    ['draftWallpaperMotion', false, 'no'],
    ['draftWallpaperPicture', true, 'yes'],
    ['draftWallpaperInSessions', true, 'yes'],
    ['fontSize', 117, '117'],
    ['terminalFontSize', 17, '17'],
    ['terminalShell', 'fish', 'tcsh-from-the-attic'],
    ['terminalLoginShells', ['zsh'], 'zsh'],
    ['editorFontSize', 17, '17'],
    ['uiFont', 'geist-sans', 'wingdings'],
    ['monoFont', 'fira-code', 'wingdings'],
    ['padding', 117, '117'],
    ['inputBarOffset', 17, '17'],
    ['shortcutOverrides', { new_session: 'mod+j' }, ['mod+j']],
    ['commandTriggers', [{ id: 'a', label: 'Plan', command: 'plan' }], { label: 'Plan' }],
    ['mobileKeyboardMode', 'native', 'floating'],
    ['favoriteModels', [model('a'), model('b')], 'a'],
    ['hiddenModels', [model('a')], {}],
    ['collapsedModelProviders', ['acme'], 'acme'],
    ['recentModels', [model('a')], null],
    ['recentAgents', ['scout'], 'scout'],
    ['recentEfforts', { 'acme/a': ['high'] }, ['high']],
    ['diffLayoutPreference', 'side-by-side', 'stacked'],
    ['showAllAgentResponses', true, 'yes'],
    ['gitChangesViewMode', 'tree', 'grid'],
  ];

  test.each(settings)('%s %p is read, reset, and saved', async (name, value, unusable) => {
    const { [name]: initial } = byDefault;
    expect(value).not.toEqual(initial);
    const host = await read({ [name]: value });
    expect(ui()[name]).toEqual(value);

    // Another client puts it back to the default, which the server stores by leaving it out.
    delete host.saved[name];
    if (name === 'autoSaveEnabled') host.saved[name] = true;
    await pass(5_000);
    await refresh();
    expect(ui()[name]).toEqual(initial);

    host.saved = { ...host.saved, [name]: unusable, ...(name === 'autoSaveEnabled' && { [name]: true }) };
    await pass(5_000);
    await refresh();
    expect(ui()[name]).toEqual(initial);
    expect(host.puts).toEqual([]);

    const stop = startSettingsSync();
    useUIStore.setState({ [name]: value });
    await pass(200);
    stop();
    expect(host.puts).toEqual([{ [name]: value }]);
  });

  test('a follow-up behavior is read, also from the switch it replaced', async () => {
    await read({ followUpBehavior: 'steer' });
    expect(useMessageQueueStore.getState().followUpBehavior).toBe('steer');
    await read();
    expect(useMessageQueueStore.getState().followUpBehavior).toBe('queue');
    await read({ queueModeEnabled: false });
    expect(useMessageQueueStore.getState().followUpBehavior).toBe('steer');
  });

  test('retired settings reach neither the store nor the copy kept for the next start', async () => {
    const retired = {
      showReasoningTraces: false, collapsibleThinkingBlocks: false, persistChatDraft: false, wideChatLayoutEnabled: true,
      codeBlockLineWrap: false, showExpandedEditTools: true, mermaidRenderingMode: 'ascii', stickyUserHeader: true,
      directoryShowHidden: false, sessionRecapEnabled: false, sessionSuggestionEnabled: false,
    };
    const host = await read({ ...retired, diffLayoutPreference: 'side-by-side' });
    expect(ui().diffLayoutPreference).toBe('side-by-side');
    expect(Object.keys(retired).filter((key) => key in ui())).toEqual([]);
    expect(mirror(host.key)).toEqual({});
  });

  test.each<[name: string, kept: unknown[], dropped: unknown[]]>([
    ['desktopUpdateChannel', ['stable', 'rc'], ['beta', true]],
    ['serverUpdateChannel', ['stable', 'rc'], ['beta', true]],
    ['tunnelMode', ['managed-remote', 'managed-local'], ['quick', null]],
    ['hiddenModels', [Array.from({ length: 900 }, (_, index) => model(`m${index}`))], [null]],
  ])('%s keeps only values it knows', (name, kept, dropped) => {
    for (const value of kept) expect(sanitizeWebSettings({ [name]: value })).toEqual({ [name]: value });
    for (const value of dropped) expect(sanitizeWebSettings({ [name]: value })).toBeNull();
  });

  test('a list of folders drops repeats and entries without a path', () => {
    const { projects } = sanitizeWebSettings({
      projects: [{ path: '/work/a/', label: ' A ' }, { path: '/work/a' }, { label: 'nowhere' }, null, { path: '/work/b', color: 'red', defaultModel: 'acme/a' }],
    })!;
    expect(projects).toEqual([
      { id: createProjectIdFromPath('/work/a')!, path: '/work/a', label: 'A' },
      { id: createProjectIdFromPath('/work/b')!, path: '/work/b', color: 'red', defaultModel: 'acme/a' },
    ]);
  });
});

describe('reading', () => {
  test('a home folder given by the desktop app wins over the saved one', () => {
    applyPersistedHomeDirectoryToWindow('/home/saved');
    expect(window.__PICHAMBER_HOME__).toBe('/home/saved');
    applyPersistedHomeDirectoryToWindow('/home/other');
    expect(window.__PICHAMBER_HOME__).toBe('/home/saved');
    delete (window as { __PICHAMBER_HOME__?: string }).__PICHAMBER_HOME__;
  });

  test('readers at the same time, and soon after, share one request', async () => {
    const host = server({ terminalShell: 'fish' });
    const release = host.hold('GET');
    const both = Promise.all([syncDesktopSettings(), syncDesktopSettings()]);
    await release();
    await both;
    await sync();
    expect(host.gets).toBe(1);
    await pass(30_000);
    await sync();
    expect(host.gets).toBe(2);
  });

  test('a failed read is not remembered', async () => {
    const host = server({ terminalShell: 'fish' });
    host.down = 'GET';
    await sync();
    expect([ui().terminalShell, host.puts]).toEqual(['auto', []]);
    host.down = null;
    await sync();
    expect(ui().terminalShell).toBe('fish');
  });

  test('an answer from an earlier visit to the same server is ignored', async () => {
    const first = server({ terminalShell: 'zsh' });
    const release = first.hold('GET');
    const early = syncDesktopSettings();
    await settle();
    await read({ terminalShell: 'fish' });
    first.saved.terminalShell = 'bash';
    first.open();
    await release();
    await early;
    expect(ui().terminalShell).toBe('fish');
    await sync();
    expect(ui().terminalShell).toBe('bash');
  });

  test('each server keeps its own copy for the next start, for the last five', async () => {
    const first = await read({
      themeId: 'dusk', useSystemTheme: false, projects: [{ path: '/work/a', sidebarCollapsed: true }], activeProjectId: 'a',
      pinnedDirectories: ['/pin', '/pin'], filesViewShowGitignored: true, openInAppId: 'zed', pwaAppName: 'Mine',
    });
    const id = createProjectIdFromPath('/work/a')!;
    const projects = [{ id, path: '/work/a', sidebarCollapsed: true }];
    const kept = { themeId: 'dusk', useSystemTheme: false, projects, activeProjectId: 'a', pinnedDirectories: ['/pin'], filesViewShowGitignored: true, openInAppId: 'zed', pwaAppName: 'Mine' };
    expect(mirror(first.key)).toEqual(kept);
    const shared = () => ['selectedThemeId', 'useSystemTheme', 'projects', 'activeProjectId', 'pinnedDirectories',
      'oc.sessions.projectCollapse', 'filesViewShowGitignored', 'openInAppId'].map((key) => localStorage.getItem(key));
    expect(shared()).toEqual(['dusk', 'false', JSON.stringify(projects), 'a', '["/pin"]', JSON.stringify([id]), 'true', 'zed']);

    const second = await read({ themeId: 'dawn' });
    expect(mirror(first.key)).toEqual(kept);
    expect(mirror(second.key)).toEqual({ themeId: 'dawn' });
    // What the second server left out goes back to its default.
    expect(shared()).toEqual(['dawn', null, null, null, null, null, 'false', null]);

    for (let more = 0; more < 4; more += 1) await read();
    expect([mirror(first.key), mirror(second.key)]).toEqual([null, { themeId: 'dawn' }]);
  });

  test('model defaults come from the same request, with fields the UI does not keep', async () => {
    const host = await read({ defaultModel: 'acme/a', defaultVariant: 'high' });
    expect(await fetchPiChamberDefaults()).toMatchObject({ defaultModel: 'acme/a', defaultVariant: 'high' });
    expect(host.gets).toBe(0);
  });

  test('after a failed read there is no shared document, and model defaults ask again', async () => {
    const host = server({ defaultModel: 'acme/a' });
    host.down = 'GET';
    expect(await loadSharedSettingsDocument()).toBeNull();
    const release = host.hold('GET');
    const defaults = fetchPiChamberDefaults();
    await settle();
    host.down = null;
    await release();
    expect(await defaults).toMatchObject({ defaultModel: 'acme/a' });
  });
});

describe('settings an older version saved', () => {
  test('this machine’s own choices are written to a file that lacks them', async () => {
    const local = { autoDeleteEnabled: true, autoDeleteAfterDays: 90, sessionRetentionAction: 'delete', autoSaveEnabled: false } as const;
    useUIStore.setState(local);
    const host = server({}, 'local');
    delete host.saved.autoSaveEnabled;
    const syncing = syncDesktopSettings();
    await settle();
    await pass(200);
    await syncing;
    expect(host.puts).toEqual([local]);
    expect(ui()).toMatchObject(local);
  });

  test('another machine only gets the auto-save choice', async () => {
    useUIStore.setState({ autoDeleteEnabled: true, autoSaveEnabled: false });
    const host = server();
    delete host.saved.autoSaveEnabled;
    void syncDesktopSettings();
    await settle();
    await pass(200);
    expect(host.puts).toEqual([{ autoSaveEnabled: false }]);
    expect(ui()).toMatchObject({ autoDeleteEnabled: false, autoSaveEnabled: false });
  });

  test('command and skill starters are dropped', async () => {
    const host = server({ draftStarters: [{ type: 'command', name: 'plan' }, { type: 'skill', name: 'review' }, { type: 'prompt', name: 'review' }] });
    delete host.saved.draftStartersScheduleTaskAdded;
    void syncDesktopSettings();
    await settle();
    await pass(200);
    expect(host.puts).toEqual([{ draftStartersScheduleTaskAdded: true }]);
    expect(ui().globalDraftStarters).toEqual([{ type: 'prompt', name: 'review' }]);
  });

  test('no saved starters means the built-in ones', async () => {
    useUIStore.setState({ globalDraftStarters: [{ type: 'prompt', name: 'mine' }] });
    await read();
    expect(ui().globalDraftStarters).toBeNull();
    expect(buildDraftStarterMigrationPatch({})).toEqual({ draftStartersScheduleTaskAdded: true });
  });
});

describe('saving', () => {
  test('quick changes become one save, and every caller waits for it', async () => {
    const host = await read();
    const states: string[] = [];
    const stop = subscribeToSettingsSaveState(() => states.push(getSettingsSaveState()));
    const release = host.hold('PUT');
    const first = change({ themeId: 'dusk', fontSize: 110 });
    await pass(199);
    const second = change({ themeId: 'dawn' });
    await pass(199);
    expect(host.puts).toEqual([]);
    await pass(1);
    expect(host.puts).toEqual([{ themeId: 'dawn', fontSize: 110 }]);
    expect([first.done, second.done, states]).toEqual([false, false, ['saving']]);
    await release();
    expect([first.done, second.done, states]).toEqual([true, true, ['saving', 'idle']]);
    stop();
  });

  test('an immediate save does not wait', async () => {
    const host = await read();
    change({ themeId: 'dusk' }, { immediate: true });
    await settle();
    expect(host.puts).toEqual([{ themeId: 'dusk' }]);
  });

  test('the answer to a save brings changes made elsewhere, and saves a read', async () => {
    const host = await read({ terminalShell: 'zsh' });
    host.saved.diffLayoutPreference = 'side-by-side';
    change({ terminalShell: 'fish' });
    await pass(200);
    expect(ui()).toMatchObject({ terminalShell: 'fish', diffLayoutPreference: 'side-by-side' });
    await sync();
    expect(host.gets).toBe(0);
  });

  test('settings missing from a save’s answer stay as they are', async () => {
    const host = await read({ themeId: 'dusk', terminalShell: 'fish' });
    host.answer = { diffLayoutPreference: 'side-by-side' };
    change({ diffLayoutPreference: 'side-by-side' });
    await pass(200);
    expect(ui()).toMatchObject({ terminalShell: 'fish', diffLayoutPreference: 'side-by-side' });
    expect(localStorage.getItem('selectedThemeId')).toBe('dusk');
  });

  test.each([null, ['nonsense']])('after a save answered with %p, settings are read again but not saved twice', async (answer) => {
    const host = await read({ terminalShell: 'zsh' });
    host.answer = answer;
    change({ terminalShell: 'fish', themeId: undefined });
    await pass(200);
    change({ terminalShell: 'fish' });
    await pass(200);
    expect(host.puts).toEqual([{ terminalShell: 'fish' }]);
    await sync();
    expect(host.gets).toBe(1);
  });

  test('a failed save says so for a while, and can be tried again', async () => {
    const host = await read();
    host.down = 'PUT';
    const failed = change({ themeId: 'dusk' });
    await pass(200);
    expect([failed.done, getSettingsSaveState()]).toEqual([true, 'error']);
    await pass(6_000);
    expect(getSettingsSaveState()).toBe('idle');
    host.down = null;
    change({ themeId: 'dusk' });
    await pass(200);
    expect(host.puts).toEqual([{ themeId: 'dusk' }, { themeId: 'dusk' }]);
  });
});

describe('a save the server already has', () => {
  const saved = { themeId: 'dusk', favoriteModels: [model('a'), model('b')], pinnedDirectories: [] };

  test.each<[what: string, changes: Doc, sent: Doc | null]>([
    ['the same values', { themeId: 'dusk', favoriteModels: [model('a'), model('b')] }, null],
    ['an equal object with an undefined field', { favoriteModels: [{ ...model('a'), label: undefined }, model('b')] }, null],
    ['one changed value among same ones', { themeId: 'dusk', fontSize: 110 }, { fontSize: 110 }],
    ['a shorter list', { favoriteModels: [model('a')] }, { favoriteModels: [model('a')] }],
    ['another order', { favoriteModels: [model('b'), model('a')] }, { favoriteModels: [model('b'), model('a')] }],
    ['a field more', { favoriteModels: [{ ...model('a'), x: 1 }, model('b')] }, { favoriteModels: [{ ...model('a'), x: 1 }, model('b')] }],
    ['an object for a list', { pinnedDirectories: {} }, { pinnedDirectories: {} }],
    ['null where nothing is saved', { tunnelSessionTtlMs: null }, { tunnelSessionTtlMs: null }],
    ['undefined where nothing is saved', { tunnelSessionTtlMs: undefined }, null],
  ])('%s', async (_, changes, sent) => {
    const host = await read(saved);
    const one = change(changes);
    await pass(200);
    expect(host.puts).toEqual(sent ? [sent] : []);
    expect([one.done, getSettingsSaveState()]).toEqual([true, 'idle']);
    // Once saved, the same change is nothing new.
    change(changes);
    await pass(200);
    expect(host.puts).toHaveLength(sent ? 1 : 0);
  });

  test('a value put back while its change is on the way is sent', async () => {
    const host = await read({ themeId: 'dusk' });
    const release = host.hold('PUT');
    change({ themeId: 'dawn' });
    await pass(200);
    change({ themeId: 'dusk', fontSize: 110 });
    await pass(200);
    expect(host.puts).toEqual([{ themeId: 'dawn' }, { themeId: 'dusk', fontSize: 110 }]);
    await release();
    expect(host.saved.themeId).toBe('dusk');
  });

  test('a forced reread sends the next change whatever it is', async () => {
    const host = await read({ themeId: 'dusk' });
    invalidateSettingsCache();
    change({ themeId: 'dusk' });
    await pass(200);
    expect([host.gets, host.puts]).toEqual([0, [{ themeId: 'dusk' }]]);
  });
});

describe('a save before the first read', () => {
  test.each<[value: string, sent: Doc[]]>([
    ['dusk', []],
    ['dawn', [{ themeId: 'dawn' }]],
  ])('waits for one read to know whether %s is new', async (themeId, sent) => {
    const host = server({ themeId: 'dusk' });
    const release = host.hold('GET');
    change({ themeId });
    await pass(200);
    void syncDesktopSettings();
    await pass(500);
    expect(host.puts).toEqual([]);
    await release();
    expect([host.gets, host.puts]).toEqual([1, sent]);
  });

  test('joins a read already on the way', async () => {
    const host = server({ themeId: 'dusk' });
    const release = host.hold('GET');
    void syncDesktopSettings();
    change({ themeId: 'dusk' });
    await pass(200);
    await release();
    expect([host.gets, host.puts]).toEqual([1, []]);
  });

  test('goes out when the read fails, or has not answered in 3 seconds', async () => {
    const failing = server({ themeId: 'dusk' });
    failing.down = 'GET';
    change({ themeId: 'dusk' });
    await pass(200);
    expect(failing.puts).toEqual([{ themeId: 'dusk' }]);

    const hung = server({ themeId: 'dusk' });
    const release = hung.hold('GET');
    change({ themeId: 'dusk' });
    await pass(3_199);
    expect(hung.puts).toEqual([]);
    await pass(1);
    expect(hung.puts).toEqual([{ themeId: 'dusk' }]);
    await release();
  });
});

describe('switching servers', () => {
  test('a waiting save goes to the old server, whose answer no longer counts', async () => {
    const old = await read({ terminalShell: 'zsh' });
    const release = old.hold('PUT');
    const late = change({ terminalShell: 'bash' });
    const next = await read({ terminalShell: 'fish' });
    expect(old.puts).toEqual([{ terminalShell: 'bash' }]);
    await release();
    expect([late.done, ui().terminalShell, next.puts]).toEqual([true, 'fish', []]);
  });

  test('a save the old server failed is not sent to the new one', async () => {
    const old = await read();
    old.down = 'PUT';
    const release = old.hold('PUT');
    const late = change({ terminalShell: 'bash' });
    const next = await read({ terminalShell: 'fish' });
    await release();
    await pass(200);
    expect([late.done, old.puts.length, next.puts, getSettingsSaveState()]).toEqual([true, 1, [], 'saving']);
    change({ terminalShell: 'fish' });
    await pass(200);
    expect([next.puts, getSettingsSaveState()]).toEqual([[], 'idle']);
  });

  test('a save still waiting for the first read is compared with neither server', async () => {
    const old = server({ themeId: 'dusk' });
    const release = old.hold('GET');
    const waiting = change({ themeId: 'dusk' });
    await pass(200);
    const next = await read({ themeId: 'dawn' });
    expect(old.puts).toEqual([{ themeId: 'dusk' }]);
    await release();
    expect([waiting.done, next.puts, next.saved.themeId]).toEqual([true, [], 'dawn']);
    // What the new server has is judged by its own settings.
    change({ themeId: 'dusk' });
    await pass(200);
    expect(next.puts).toEqual([{ themeId: 'dusk' }]);
  });
});

describe('the app’s own settings access', () => {
  const useAccess = (fail: unknown) => registerRuntimeAPIs({
    settings: { load: async () => { throw fail; }, save: async () => { throw fail; } },
  } as unknown as RuntimeAPIs);

  test.each([new Error('UI authentication required'), { status: 401 }, { response: { status: 401 } }])(
    'a refused sign-in is not tried again another way (%p)', async (refusal) => {
      const host = server({ terminalShell: 'fish' });
      useAccess(refusal);
      await sync();
      change({ themeId: 'dusk' });
      await pass(200);
      expect([host.gets, host.puts, getSettingsSaveState()]).toEqual([0, [], 'error']);
    });

  test('any other failure goes to the server directly', async () => {
    const host = server({ terminalShell: 'fish' });
    useAccess(new Error('bridge closed'));
    await sync();
    change({ themeId: 'dusk' });
    await pass(200);
    expect([ui().terminalShell, host.puts]).toEqual(['fish', [{ themeId: 'dusk' }]]);
  });

  test('is used for both when it works', async () => {
    const host = server();
    const saves: unknown[] = [];
    registerRuntimeAPIs({
      settings: {
        load: async () => ({ settings: { ...host.saved, terminalShell: 'zsh' }, source: 'web' }),
        save: async (changes: Doc) => { saves.push(changes); return { ...host.saved, terminalShell: 'fish' }; },
      },
    } as unknown as RuntimeAPIs);
    await sync();
    expect(ui().terminalShell).toBe('zsh');
    change({ themeId: 'dusk' });
    await pass(200);
    expect([ui().terminalShell, saves, host.gets, host.puts]).toEqual(['fish', [{ themeId: 'dusk' }], 0, []]);
  });
});

describe('reading again later', () => {
  test('a burst of reasons to look costs one request', async () => {
    const host = await read();
    host.saved.sidebarViewMode = 'timeline';
    await pass(4_999);
    await refresh();
    expect(host.gets).toBe(0);
    await pass(1);
    await settle(() => Promise.all([refreshDesktopSettings(), refreshDesktopSettings(), refreshDesktopSettings()]));
    expect([host.gets, ui().sidebarViewMode]).toEqual([1, 'timeline']);
  });

  test('takes the folder list, but not which folder another client has open', async () => {
    const heard: Doc[] = [];
    const listen = (event: Event) => heard.push((event as CustomEvent<Doc>).detail);
    window.addEventListener('pichamber:settings-synced', listen);
    const host = await read({ projects: [{ path: '/work/a' }], activeProjectId: 'a' });
    host.saved = { ...host.saved, projects: [{ path: '/work/b' }], activeProjectId: 'b' };
    await pass(5_000);
    await refresh();
    window.removeEventListener('pichamber:settings-synced', listen);
    const listed = (path: string) => [{ id: createProjectIdFromPath(path)!, path }];
    expect(heard.map(({ projects, activeProjectId }) => [projects, activeProjectId])).toEqual([[listed('/work/a'), 'a'], [listed('/work/b'), undefined]]);
    expect([mirror(host.key).activeProjectId, localStorage.getItem('activeProjectId')]).toEqual(['a', 'a']);
  });

  test('a failed look changes nothing', async () => {
    const host = await read({ sidebarViewMode: 'timeline' });
    host.down = 'GET';
    await pass(5_000);
    await refresh();
    expect(ui().sidebarViewMode).toBe('timeline');
  });

  test('waits for its own changes to be saved', async () => {
    const host = await read({ sidebarViewMode: 'timeline' });
    await pass(5_000);
    const release = host.hold('PUT');
    change({ sidebarViewMode: 'folder' });
    await refresh();
    await pass(200);
    await refresh();
    expect([host.gets, host.puts.length]).toEqual([0, 1]);
    await release();
  });

  test('drops an answer older than a change made meanwhile', async () => {
    const host = await read({ sidebarViewMode: 'workspace' });
    await pass(5_000);
    const release = host.hold('GET');
    const looking = refreshDesktopSettings();
    await settle();
    useUIStore.getState().setSidebarViewMode('timeline');
    change({ sidebarViewMode: 'timeline' });
    await pass(200);
    await release();
    await looking;
    expect(ui().sidebarViewMode).toBe('timeline');
    // Nor does the old answer decide what the server already has.
    change({ sidebarViewMode: 'workspace' });
    await pass(200);
    expect(host.puts).toEqual([{ sidebarViewMode: 'timeline' }, { sidebarViewMode: 'workspace' }]);
  });
});

describe('changes that save themselves', () => {
  const store = () => useUIStore.getState();

  test('model choices go out when the app closes or changes server, only the changed ones', async () => {
    const saved = { hiddenModels: [model('a'), model('b')], favoriteModels: [model('a')] };
    const old = await read(saved);
    const stop = startSettingsSync();
    store().toggleFavoriteModel('acme', 'a');
    store().toggleFavoriteModel('acme', 'c');
    const next = await read(saved);
    expect([old.puts, next.puts]).toEqual([[{ favoriteModels: [model('c')] }], []]);

    store().toggleHiddenModel('acme', 'b');
    stop();
    await settle();
    expect(next.puts).toEqual([{ hiddenModels: [model('a')] }]);
    store().toggleHiddenModel('acme', 'a');
    await pass(200);
    expect(next.puts).toHaveLength(1);
  });

  test('looking again does not undo a choice not sent yet', async () => {
    const host = await read({ hiddenModels: [model('a')] });
    await pass(5_000);
    const stop = startSettingsSync();
    store().toggleHiddenModel('acme', 'b');
    const chosen = store().hiddenModels;
    await refresh();
    expect(store().hiddenModels).toEqual(chosen);
    await pass(200);
    expect(host.saved.hiddenModels).toEqual(chosen);
    stop();
  });

  test('each change is saved once however often it is started, and it can start again', async () => {
    const host = await read();
    const stop = startSettingsSync();
    startSettingsSync()();
    store().setTerminalShell('fish');
    await pass(200);
    stop();
    store().setTerminalShell('zsh');
    await pass(200);
    expect(host.puts).toEqual([{ terminalShell: 'fish' }]);
    startSettingsSync()();
  });

  test('settings are read again when the page is seen or the network is back, until it stops', async () => {
    const host = await read();
    const stop = startSettingsSync();
    const signals = [() => window.dispatchEvent(new Event('focus')), () => window.dispatchEvent(new Event('online')), () => document.dispatchEvent(new Event('visibilitychange'))];
    for (const signal of signals) {
      await pass(5_000);
      await settle(signal);
    }
    expect(host.gets).toBe(3);
    Object.assign(document, { visibilityState: 'hidden' });
    await pass(5_000);
    await settle(signals[2]);
    Object.assign(document, { visibilityState: 'visible' });
    stop();
    for (const signal of signals) await settle(signal);
    expect(host.gets).toBe(3);
  });
});
