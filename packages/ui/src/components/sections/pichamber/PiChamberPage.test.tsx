import { mount, setGlobal, settle, wholePage } from '@/test-kit/page';
import { holdWaitsFrom, pass } from '@/test-kit/clock';
import type { RuntimeAPIs } from '@/lib/api/types';
import type { ThemeContextValue } from '@/contexts/theme-system-context';
import type { Theme } from '@/types/theme';
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const LOCAL = 'http://127.0.0.1:4020';
type Doc = Record<string, unknown>;
type Switch = { supported: boolean; enabled: boolean; active?: boolean };

const isOn = (enabled: boolean): Switch => ({ supported: true, enabled });

/** The server that keeps the settings, and the desktop app that keeps its own. */
class Computer {
  isDown = false;
  settings: Doc = {};
  sessionDefaults: Doc = {};
  shells: Array<{ id: string; name: string; supportsLogin: boolean }> | null = [{ id: 'auto', name: 'Auto', supportsLogin: false }, { id: 'zsh', name: 'Z shell', supportsLogin: true }, { id: 'cmd', name: 'Command Prompt', supportsLogin: false }];
  switches: Record<string, Switch> = { launch_at_login: isOn(false), minimize_to_tray: isOn(false), close_to_tray: isOn(true), keep_awake: { ...isOn(false), active: false }, process_performance_recording: { ...isOn(false), active: false } };
  /** Switches the app will not turn. */
  refuses: string[] = [];
  restarts = 0;
  cannotRestart = false;
  browserDataCleared = 0;
  wallpaperPicture: string | null = null;
  notified = 0;

  answer(method: string, path: string, body: Doc): unknown {
    if (this.isDown) return Response.json({ error: { code: 'DAEMON_REQUEST_FAILED' } }, { status: 500 });
    switch (path) {
      case '/api/pi/ui-settings': return Object.assign(this.settings, method === 'PUT' ? body : {});
      case '/api/pi/settings': return { pi: { global: {}, project: { trusted: true } }, pichamber: { version: 1, ...this.sessionDefaults } };
      case '/api/pi/settings/defaults': {
        for (const [key, value] of Object.entries(body)) {
          if (key === 'defaultThinkingByModel') this.sessionDefaults[key] = { ...this.sessionDefaults[key] as Doc, ...value as Doc };
          else this.sessionDefaults[key] = value ?? undefined;
        }
        return { pichamber: { version: 1, ...this.sessionDefaults } };
      }
      case '/api/pi/providers': return { providers: [{ id: 'acme', label: 'Acme', authenticated: true, models: [
        { id: 'big', providerId: 'acme', label: 'Big', available: true, reasoning: true, thinkingLevels: ['off', 'low', 'high'] },
        { id: 'small', providerId: 'acme', label: 'Small', available: true },
      ] }] };
      case '/api/pi/session-shelf': return { sessions: {} };
      case '/api/server-browser/clear-data': this.browserDataCleared += 1; return {};
      case '/api/wallpaper-image':
        this.wallpaperPicture = method === 'PUT' ? 'aaaaaaaaaaaaaaaa' : null;
        return { version: this.wallpaperPicture };
      default: return new Response('', { status: 404 });
    }
  }

  async invoke(command: string, { enabled }: Doc): Promise<unknown> {
    if (command === 'desktop_restart') {
      if (this.cannotRestart) throw new Error('no');
      this.restarts += 1;
      return null;
    }
    const [, action, name] = /^desktop_(get|set)_(.+)$/.exec(command) ?? [];
    if (action === 'set' && !this.refuses.includes(name)) this.switches[name] = { ...this.switches[name], enabled: enabled as boolean, ...('active' in this.switches[name] ? { active: enabled as boolean } : {}) };
    return structuredClone(this.switches[name] ?? null);
  }
}

// Saves wait 200 ms for more changes.
holdWaitsFrom(200);

let computer: Computer;
let device = { isMobile: false };
const toasts: string[] = [];
const say = (text: string) => toasts.push(text);
mock.module('@/components/ui', () => ({ toast: { success: say, error: say, message: say } }));
mock.module('@/hooks/useProviderLogo', () => ({ useProviderLogo: () => ({ src: null, onError: () => {}, hasLogo: false }) }));
const realDevice = await import('@/lib/device');
mock.module('@/lib/device', () => ({ ...realDevice, useDeviceInfo: () => ({ ...realDevice.getDeviceInfo(), ...device }) }));
setGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close: () => {} }));
setGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const { pathname } = new URL(input instanceof Request ? input.url : String(input), LOCAL);
  const answer = computer.answer(init.method ?? 'GET', pathname, typeof init.body === 'string' ? JSON.parse(init.body) as Doc : {});
  return answer instanceof Response ? answer : Response.json(answer);
});

const { PiChamberPage } = await import('./PiChamberPage');
const { GitSettings } = await import('./GitSettings');
const { RuntimeAPIContext } = await import('@/contexts/runtimeAPIContext');
const { registerRuntimeAPIs } = await import('@/contexts/runtimeAPIRegistry');
const { ThemeSystemContext } = await import('@/contexts/theme-system-context');
const { buildSettingsSearchResults } = await import('@/lib/settings/search');
const { startSettingsSync } = await import('@/lib/settingsSync');
const { useUIStore } = await import('@/stores/useUIStore');
const { useMessageQueueStore } = await import('@/stores/messageQueueStore');
const { switchRuntimeEndpoint } = await import('@/lib/runtime-switch');
const { getDefaultTheme } = await import('@/lib/theme/themes');

type Page = Parameters<typeof PiChamberPage>[0]['page'] | 'git';
interface Around { desktop?: 'darwin' | 'win32'; phone?: boolean; theme?: Partial<ThemeContextValue>; editor?: boolean }

const browser = window as unknown as Doc;
const theme = (name: string, variant: 'light' | 'dark'): Theme => ({
  ...getDefaultTheme(variant === 'dark'), metadata: { ...getDefaultTheme(variant === 'dark').metadata, id: name.toLowerCase().replace(' ', '-'), name, variant },
});
const chosen: unknown[] = [];
const themes: ThemeContextValue = {
  currentTheme: theme('Vitesse Dark', 'dark'), availableThemes: [theme('Vitesse Light', 'light'), theme('Vitesse Dark', 'dark')],
  customThemesLoading: false, reloadCustomThemes: async () => { chosen.push('reload'); },
  themeMode: 'dark', setThemeMode: (mode) => { chosen.push(mode); },
  lightThemeId: 'vitesse-light', darkThemeId: 'vitesse-dark',
  setThemeFamily: (light, dark) => { chosen.push([light, dark]); },
};
const open = async (page: Page, { desktop, phone = false, theme: changed, editor = false }: Around = {}) => {
  Object.assign(browser, {
    __PICHAMBER_ELECTRON__: desktop ? { runtime: 'electron' } : undefined,
    __PICHAMBER_LOCAL_ORIGIN__: desktop ? LOCAL : undefined,
    __PICHAMBER_PLATFORM__: desktop,
    __PICHAMBER_DESKTOP__: desktop ? { invoke: (command: string, args: Doc = {}) => computer.invoke(command, args) } : undefined,
  });
  device = { isMobile: phone };
  const apis = {
    runtime: { platform: desktop ? 'desktop' : 'web' },
    editor: editor ? {} : undefined,
    terminal: { listShells: async () => { if (!computer.shells) throw new Error('No answer'); return computer.shells; } },
    notifications: { notify: async () => { computer.notified += 1; return true; } },
  } as unknown as RuntimeAPIs;
  registerRuntimeAPIs(apis);
  const view = await mount(
    <RuntimeAPIContext.Provider value={apis}>
      <ThemeSystemContext.Provider value={{ ...themes, ...changed }}>
        {page === 'git' ? <GitSettings /> : <PiChamberPage page={page} />}
      </ThemeSystemContext.Provider>
    </RuntimeAPIContext.Provider>,
  );
  for (let turn = 0; turn < 4; turn += 1) await settle();
  return view;
};
const click = async (name: string) => { await wholePage.click(name); await settle(); };
const type = async (name: string, value: string) => { await wholePage.type(name, value); await wholePage.fire(name, 'focusout'); await settle(); };
const isChecked = (name: string) => wholePage.find(name).getAttribute('aria-checked') === 'true';
const anchors = () => wholePage.select('[data-settings-item]').map((element) => element.getAttribute('data-settings-item')!);
const row = (item: string) => wholePage.select(`[data-settings-item="${item}"]`)[0];

const fresh = useUIStore.getState();
beforeEach(async () => {
  computer = new Computer();
  toasts.length = 0;
  chosen.length = 0;
  localStorage.clear();
  useUIStore.setState(fresh, true);
  await settle(() => switchRuntimeEndpoint({ apiBaseUrl: LOCAL, runtimeKey: 'local' }));
});

/** Kept on this device; the rest is on the server, for every device. */
const DEVICE_ONLY = ['fileEditorKeymap', 'showTerminalQuickKeysOnDesktop', 'chatLinkTarget', 'dockBadgeEnabled'];

/** Each control: how it is used, and the setting it leaves. */
const CONTROLS: Array<[Page, Around, Array<[string, true | string | null, Doc]>]> = [
  ['general', {}, [
    ['Vim', true, { fileEditorKeymap: 'vim' }],
    ['Auto-save files', true, { autoSaveEnabled: !fresh.autoSaveEnabled }],
    ['Always show editor toolbar', true, { expandedEditorToolbar: !fresh.expandedEditorToolbar }],
    ['Terminal quick keys', true, { showTerminalQuickKeysOnDesktop: !fresh.showTerminalQuickKeysOnDesktop }],
    ['Terminal shell', 'Z shell', { terminalShell: 'zsh' }],
    ['Start as login shell', true, { terminalLoginShells: ['zsh'] }],
    ['PiChamber browser', true, { chatLinkTarget: 'pichamber' }],
  ]],
  ['appearance', { phone: false }, [
    ['Threads', true, { sidebarViewMode: 'threads' }],
    ['Wrap long lines in files and diffs', true, { wrapLinesByDefault: !fresh.wrapLinesByDefault }],
    ['Time format', '24-hour', { timeFormatPreference: '24h' }],
    ['Week starts on', 'Sunday', { weekStartPreference: 'sunday' }],
    ['Interface font', 'Geist Sans', { uiFont: 'geist-sans' }],
    ['Interface font size', '#110', { fontSize: 110 }],
    ['Terminal font size', '#15', { terminalFontSize: 15 }],
    ['Reset terminal font size', true, { terminalFontSize: fresh.terminalFontSize }],
    ['Editor font size', '#16', { editorFontSize: 16 }],
    ['Spacing density', '#90', { padding: 90 }],
    ['Reset spacing density', true, { padding: 100 }],
    ['Reset interface font', true, { uiFont: fresh.uiFont }],
    ['Halftone', true, { draftWallpaper: 'halftone' }],
    ['Show wallpaper in open sessions', true, { draftWallpaperInSessions: !fresh.draftWallpaperInSessions }],
    ['Moving wallpaper', true, { draftWallpaperMotion: !fresh.draftWallpaperMotion }],
    ['Mobile keyboard behavior', 'Follow browser', { mobileKeyboardMode: 'native' }],
    ['Reset mobile keyboard behavior', true, { mobileKeyboardMode: 'resize-content' }],
    ['Install orientation', 'Portrait lock', { pwaOrientation: 'portrait' }],
    ['Install app name', '#Studio', { pwaAppName: 'Studio' }],
  ]],
  ['appearance', { desktop: 'darwin' }, [['Dock badge', true, { dockBadgeEnabled: !fresh.dockBadgeEnabled }]]],
  ['chat', {}, [
    ['Diff layout: Always side-by-side', true, { diffLayoutPreference: 'side-by-side' }],
    ['Show all agent responses', true, { showAllAgentResponses: !fresh.showAllAgentResponses }],
    ['Show starters on the new session screen', true, { draftStartersVisible: !fresh.draftStartersVisible }],
  ]],
  ['sessions', {}, [
    ['Show deletion dialog', true, { showDeletionDialog: !fresh.showDeletionDialog }],
    ['Turn on', true, { sessionAutoArchiveAfterDays: 7 }],
    ['Days before an idle session is archived', '#14', { sessionAutoArchiveAfterDays: 14 }],
    ['Days after archiving before a session is deleted', '#30', { sessionAutoDeleteAfterDays: 30 }],
  ]],
  ['notifications', { desktop: 'win32' }, [
    ['Notify while app is focused', true, { notificationMode: 'always' }],
    ['Notify when work is completed', true, { notifyOnCompletion: !fresh.notifyOnCompletion }],
    ['Notify when work fails', true, { notifyOnError: !fresh.notifyOnError }],
    ['Notify when an extension is waiting for your answer', true, { notifyOnInputNeeded: !fresh.notifyOnInputNeeded }],
    ['Enable notifications', true, { nativeNotificationsEnabled: false }],
  ]],
  ['git', {}, [
    ['Git changes view mode: Tree view', true, { gitChangesViewMode: 'tree' }],
    ['Display gitignored files', true, { filesViewShowGitignored: true }],
  ]],
];

test.each(CONTROLS)('every control on %s %p saves its own setting', async (page, around, controls) => {
  useUIStore.setState({ sessionAutoArchiveAfterDays: 0, nativeNotificationsEnabled: true, notificationMode: 'hidden-only' });
  await open(page, around);
  const stop = startSettingsSync();
  const left: Doc[] = [];
  for (const [name, use, expected] of controls) {
    if (use === true) await click(name);
    else if (use?.startsWith('#')) await type(name, use.slice(1));
    else await wholePage.pick(name, use!);
    await pass(200);
    const kept = { ...useUIStore.getState() as unknown as Doc, ...computer.settings };
    left.push(Object.fromEntries(Object.keys(expected).map((key) => [key, kept[key]])));
  }
  stop();
  expect(left).toEqual(controls.map(([, , expected]) => expected));
  const changed = controls.flatMap(([, , expected]) => Object.keys(expected));
  expect(changed.filter((key) => !(key in computer.settings))).toEqual(changed.filter((key) => DEVICE_ONLY.includes(key)));
});

test.each<[string, Around & { isWeb?: boolean }]>([
  ['a browser', {}], ['a phone', { phone: true }], ['the Mac app', { desktop: 'darwin' }], ['the Windows app', { desktop: 'win32' }],
])('whatever settings search finds in %s is on its page', async (_what, around) => {
  computer.sessionDefaults = { defaultModel: { providerId: 'acme', modelId: 'big' } };
  if (around.desktop === 'darwin') Object.assign(computer.switches, { minimize_to_tray: null, close_to_tray: null });
  useUIStore.setState({ nativeNotificationsEnabled: true });
  const { desktop, phone = false } = around;
  const runtimeCtx = {
    isVSCode: false, isWeb: !desktop, isDesktop: Boolean(desktop), isMobile: phone, isDesktopLocalOrigin: Boolean(desktop),
    isMac: desktop === 'darwin', isWindows: desktop === 'win32', isLinux: false, isWindowsArm64: false,
  };
  for (const page of ['general', 'appearance', 'chat', 'sessions', 'shortcuts', 'notifications'] as const) {
    const view = await open(page, around);
    const found = 'aeiou'.split('').flatMap((query) => buildSettingsSearchResults({ query, runtimeCtx, visiblePageSlugs: [page] }));
    const missing = found.map(({ id }) => id).filter((id) => !anchors().includes(id));
    expect({ page, found: found.length > 0, missing: [...new Set(missing)] }).toEqual({ page, found: true, missing: page === 'notifications' && !desktop ? ['notifications.events'] : [] });
    await view.unmount();
  }
});

describe('Appearance', () => {
  const many = ['PiChamber Light', 'PiChamber Dark', 'Vitesse Light', 'Vitesse Dark', 'Nord Dark', 'Paper Light', 'Ocean Dark', 'Ember Dark', 'Ocean Dark']
    .map((name, index) => { const made = theme(name, name.endsWith('Dark') ? 'dark' : 'light'); return { ...made, metadata: { ...made.metadata, id: `${made.metadata.id}-${index}` } }; });
  const pills = () => wholePage.select('[role=radio]').map((radio) => radio.getAttribute('aria-label')!).slice(0, wholePage.select('[role=radio]').findIndex((radio) => radio.getAttribute('aria-label') === 'None'));

  test('themes are offered in pairs, five at first with the current one among them', async () => {
    await open('appearance', { theme: { availableThemes: many, currentTheme: many[7] } });
    const first = ['PiChamber', 'Vitesse', 'Nord, dark only', 'Paper, light only'];
    expect(pills()).toEqual([...first, 'Ember, dark only']);
    expect(isChecked('Ember, dark only')).toBe(true);
    await click('Show all 7 themes');
    // Two themes called Ocean Dark are both there.
    expect(pills()).toEqual([...first, 'Ocean, dark only', 'Ember, dark only', 'Ocean, dark only']);
    await click('Vitesse');
    await wholePage.press('Nord, dark only', 'Enter');
    await wholePage.press('Paper, light only', 'a');
    await click('Light');
    await click('Reload themes');
    expect(chosen).toEqual([['vitesse-light-2', 'vitesse-dark-3'], [undefined, 'nord-dark-4'], 'light', 'reload']);
    await click('Show fewer');
    expect(pills()).toHaveLength(5);
  });

  test('five themes or fewer need no Show all', async () => {
    await open('appearance');
    expect(pills()).toEqual(['Vitesse']);
    expect(wholePage.text()).not.toContain('Show all');
  });

  test.each([['workspace', false], ['timeline', true]] as const)('with the %s sidebar, Legacy views starts open: %p', async (sidebarViewMode, isOpen) => {
    useUIStore.setState({ sidebarViewMode });
    await open('appearance');
    const legacy = wholePage.select('details').find((details) => details.textContent.startsWith('Legacy views'))!;
    expect(legacy.hasAttribute('open')).toBe(isOpen);
    // One radio per tile: the drawing in it is only a drawing.
    expect(row('appearance.sidebar-view').descendants().filter((element) => element.matches('[role=radio]')).map((radio) => radio.getAttribute('aria-checked')))
      .toEqual(['workspace', 'folder', 'threads', 'timeline'].map((mode) => String(mode === sidebarViewMode)));
  });

  test('an editor, which lists one folder, offers no view that sorts by folder', async () => {
    useUIStore.setState({ sidebarViewMode: 'workspace' });
    await open('appearance', { editor: true });
    const views = () => row('appearance.sidebar-view').descendants().filter((element) => element.matches('[role=radio]')).map((radio) => [radio.getAttribute('aria-label'), radio.getAttribute('aria-checked')]);
    expect(views()).toEqual([['Threads', 'true'], ['Timeline', 'false']]);
    await click('Timeline');
    expect([views(), useUIStore.getState().sidebarViewMode]).toEqual([[['Threads', 'false'], ['Timeline', 'true']], 'timeline']);
  });

  test('without a pattern there is nothing to move or to show in sessions', async () => {
    await open('appearance');
    expect(['Moving wallpaper', 'Show wallpaper in open sessions', 'Show picture behind the pattern'].map((name) => wholePage.find(name).disabled || wholePage.find(name).getAttribute('aria-disabled') === 'true')).toEqual([true, true, true]);
    await settle(() => useUIStore.setState({ draftWallpaperImageVersion: 'aaaaaaaaaaaaaaaa', draftWallpaperPicture: true }));
    await click('Remove');
    expect([useUIStore.getState().draftWallpaperImageVersion, useUIStore.getState().draftWallpaperPicture]).toEqual([null, false]);
  });

  test('an install name that cannot be read cannot be overwritten', async () => {
    computer.isDown = true;
    await open('appearance');
    expect(wholePage.text()).toContain('The install name and orientation could not be read.');
    expect([wholePage.has('Install app name'), wholePage.has('Install orientation'), wholePage.has('Mobile keyboard behavior')]).toEqual([false, false, true]);
  });

  test('an emptied install name is the usual one again', async () => {
    computer.settings.pwaAppName = 'Studio';
    await open('appearance');
    expect(wholePage.find('Install app name').value).toBe('Studio');
    await wholePage.type('Install app name', '  ');
    await wholePage.press('Install app name', 'Enter');
    await pass(200);
    expect([wholePage.find('Install app name').value, computer.settings.pwaAppName]).toEqual(['PiChamber - AI Coding Assistant', '']);
    expect(wholePage.find('Reset install app name').disabled).toBe(true);
  });

  test('the input bar offset is for phones', async () => {
    await open('appearance');
    expect(wholePage.text()).not.toContain('Input bar offset');
    await open('appearance', { phone: true });
    await wholePage.click(wholePage.select('[data-settings-item="appearance.input-bar-offset"]')[0].descendants().find((element) => element.getAttribute('aria-label') === 'Increase value')!);
    expect(useUIStore.getState().inputBarOffset).toBe(5);
  });
});

describe('General', () => {
  test.each<[string, Array<{ id: string; name: string; supportsLogin: boolean }> | null, boolean]>([
    ['the server lists it', [{ id: 'zsh', name: 'Z shell', supportsLogin: true }], true],
    ['the server cannot say', null, false],
  ])('the chosen shell stays listed when %s', async (_what, shells, canLogIn) => {
    computer.shells = shells;
    useUIStore.setState({ terminalShell: 'zsh', terminalLoginShells: ['zsh', 'fish'] });
    await open('general');
    expect(wholePage.find('Terminal shell').textContent).toBe(shells ? 'Z shell' : 'zsh');
    expect(wholePage.has('Start as login shell')).toBe(canLogIn);
    if (!canLogIn) return;
    await click('Start as login shell');
    expect(useUIStore.getState().terminalLoginShells).toEqual(['fish']);
  });

  test('clearing browsing data asks first', async () => {
    await open('general');
    await click('Clear');
    await click('Cancel');
    expect(computer.browserDataCleared).toBe(0);
    await click('Clear');
    await click('Clear browsing data');
    expect([computer.browserDataCleared, toasts, wholePage.has('Clear')]).toEqual([1, ['Browsing data cleared'], true]);
  });

  const switches = ['Start PiChamber when you log in', 'Minimize to the system tray', 'Close to the system tray', 'Keep computer awake while PiChamber is running', 'Record Electron process performance'];

  test('the desktop app\'s own switches turn, and turn back when it refuses', async () => {
    computer.switches.minimize_to_tray.supported = false;
    computer.refuses = ['keep_awake'];
    await open('general', { desktop: 'win32' });
    expect(switches.filter((name) => wholePage.has(name))).toEqual(switches.filter((name) => !name.startsWith('Minimize')));
    for (const name of switches) if (wholePage.has(name)) await click(name);
    expect(switches.filter((name) => wholePage.has(name)).map(isChecked)).toEqual([true, false, false, true]);
    expect([computer.switches.launch_at_login.enabled, computer.switches.close_to_tray.enabled]).toEqual([true, false]);
    expect(wholePage.select('[role=status]').map((status) => status.textContent)).toEqual(['This could not be changed.']);
    expect(wholePage.text()).not.toContain('menu bar');
  });

  test('a recording that stops by itself says so', async () => {
    computer.switches.process_performance_recording = { ...isOn(true), active: true };
    await open('general', { desktop: 'win32' });
    expect(wholePage.text()).not.toContain('Not recording');
    computer.switches.process_performance_recording.active = false;
    await pass(10_000);
    expect(wholePage.text()).toContain('Not recording: the file could not be written.');
  });

  test('a browser has no desktop switches', async () => {
    await open('general');
    expect([...switches, 'Show PiChamber in the menu bar'].filter((name) => wholePage.has(name))).toEqual([]);
  });

  test('the menu bar item changes with a restart', async () => {
    await open('general', { desktop: 'darwin' });
    const name = 'Show PiChamber in the menu bar';
    expect([isChecked(name), wholePage.has('Save and restart')]).toEqual([true, false]);
    await click(name);
    expect(computer.settings.desktopMacMenuBarEnabled).toBeUndefined();
    computer.isDown = true;
    await click('Save and restart');
    expect([wholePage.text().includes('This could not be saved.'), computer.restarts]).toEqual([true, 0]);
    computer.isDown = false;
    computer.cannotRestart = true;
    await click('Save and restart');
    expect(wholePage.text()).toContain('Saved. Restart PiChamber yourself to apply it.');
    expect([computer.settings.desktopMacMenuBarEnabled, wholePage.has('Save and restart')]).toEqual([false, false]);
    computer.cannotRestart = false;
    await click(name);
    await click('Save and restart');
    expect([computer.settings.desktopMacMenuBarEnabled, computer.restarts]).toEqual([true, 1]);
  });

  test('a menu bar setting that cannot be read cannot be changed', async () => {
    computer.isDown = true;
    await open('general', { desktop: 'darwin' });
    expect(wholePage.text()).toContain('This setting could not be read.');
    await click('Show PiChamber in the menu bar');
    expect(wholePage.has('Save and restart')).toBe(false);
  });
});

test('follow-ups are chosen for this device', async () => {
  await open('chat');
  await click('Follow-up behavior: Steering');
  await click('Follow-up behavior: Follow-up');
  expect(useMessageQueueStore.getState().followUpBehavior).toBe('queue');
  await click('Follow-up behavior: Steering');
  expect(useMessageQueueStore.getState().followUpBehavior).toBe('steer');
});

describe('Sessions', () => {
  test('what new sessions start with is saved on the server', async () => {
    computer.sessionDefaults = { defaultModel: { providerId: 'acme', modelId: 'big' } };
    await open('sessions');
    await wholePage.pick('Default thinking', 'High');
    await settle();
    await wholePage.pick('Extension interface', 'Standard dialogs');
    await settle();
    await click('Generate session titles');
    await type('Default retry limit', '12');
    expect(computer.sessionDefaults).toEqual({
      defaultModel: { providerId: 'acme', modelId: 'big' }, defaultThinkingByModel: { 'acme/big': 'high' }, extensionUi: 'dialogs', autoGenerateTitles: false, defaultRetryLimit: 10,
    });
  });

  test('thinking is offered only for a model that thinks, and nothing when the server cannot say', async () => {
    computer.sessionDefaults = { defaultModel: { providerId: 'acme', modelId: 'small' } };
    await open('sessions');
    expect(wholePage.has('Default thinking')).toBe(false);
    computer.isDown = true;
    await open('sessions');
    expect(wholePage.text()).toContain('Session defaults are unavailable.');
  });

  test('archiving is suggested while it is off, and deleting warns while it is on', async () => {
    const says = () => [wholePage.has('Turn on'), wholePage.text().includes("Deleted sessions can't be restored.")];
    useUIStore.setState({ sessionAutoArchiveAfterDays: 0, sessionAutoDeleteAfterDays: 0 });
    await open('sessions');
    expect(says()).toEqual([true, false]);
    await type('Days after archiving before a session is deleted', '30');
    await click('Turn on');
    expect(says()).toEqual([false, true]);
    await type('Days before an idle session is archived', '');
    await type('Days after archiving before a session is deleted', '');
    expect(says()).toEqual([true, false]);
    expect([useUIStore.getState().sessionAutoArchiveAfterDays, useUIStore.getState().sessionAutoDeleteAfterDays]).toEqual([0, 0]);
  });
});

describe('Shortcuts', () => {
  const field = (label: string) => wholePage.find(`Shortcut: ${label}`);
  const rowOf = (label: string) => field(label).parentElement!;
  const inRow = async (label: string, button: string) => {
    let around = rowOf(label);
    while (!around.descendants().some((element) => element.textContent === button && element.matches('button'))) around = around.parentElement!;
    await wholePage.click(around.descendants().find((element) => element.textContent === button && element.matches('button'))!);
    await settle();
  };
  const record = async (label: string, key: string, held: Doc = { ctrlKey: true }) => {
    await wholePage.fire(field(label), 'focusin');
    await wholePage.press(field(label), key, held);
  };
  const overrides = () => useUIStore.getState().shortcutOverrides;

  test('a recorded combination counts once it is saved, and Reset takes it back', async () => {
    await open('shortcuts');
    const usual = field('Cycle thinking').value;
    await wholePage.fire(field('Cycle thinking'), 'focusin');
    expect(field('Cycle thinking').value).toBe('Press keys...');
    await wholePage.press(field('Cycle thinking'), 'Escape');
    expect(field('Cycle thinking').value).toBe(usual);
    await record('Cycle thinking', 'j', { ctrlKey: true, altKey: true });
    expect(overrides()).toEqual({});
    await inRow('Cycle thinking', 'Save changes');
    expect(overrides()).toEqual({ cycle_thinking_variant: 'mod+alt+j' });
    await inRow('Cycle thinking', 'Reset');
    expect([overrides(), field('Cycle thinking').value]).toEqual([{}, usual]);
  });

  test('Tab, and a modifier alone, record nothing', async () => {
    await open('shortcuts');
    const usual = field('Focus input').value;
    for (const [key, held] of [['Tab', {}], ['Tab', { shiftKey: true }], ['Control', { ctrlKey: true }]] as const) await record('Focus input', key, held);
    await wholePage.press(field('Focus input'), 'Escape');
    expect(field('Focus input').value).toBe(usual);
  });

  test('a combination another action has is taken only on a yes', async () => {
    await open('shortcuts');
    await record('Focus input', 'p');
    await inRow('Focus input', 'Save changes');
    const asks = () => wholePage.select('[role=alert]').map((alert) => alert.textContent);
    expect(asks()[0]).toContain('is already used by "Open command palette"');
    await click('Cancel');
    expect([overrides(), asks()]).toEqual([{}, []]);
    await inRow('Focus input', 'Save changes');
    await click('Overwrite');
    expect(overrides()).toEqual({ focus_input: 'mod+p', open_command_palette: '__unassigned__' });
    expect(wholePage.text()).toContain('This shortcut can conflict with browser defaults.');
    await click('Reset all');
    expect([overrides(), wholePage.text().includes('can conflict')]).toEqual([{}, false]);
  });

  test('Clear unassigns a shortcut directly and Reset restores it', async () => {
    await open('shortcuts');
    const usual = field('Focus input').value;
    await inRow('Focus input', 'Clear');
    expect([overrides(), field('Focus input').value]).toEqual([{ focus_input: '__unassigned__' }, 'Unassigned']);
    await inRow('Focus input', 'Reset');
    expect([overrides(), field('Focus input').value]).toEqual([{}, usual]);

    const usualPrefix = field('Switch context panel surface').value;
    await inRow('Switch context panel surface', 'Clear');
    expect([overrides(), field('Switch context panel surface').value]).toEqual([
      { switch_context_surface: '__unassigned__' },
      'Unassigned',
    ]);
    await inRow('Switch context panel surface', 'Reset');
    expect([overrides(), field('Switch context panel surface').value]).toEqual([{}, usualPrefix]);
  });

  test('browser-conflict warning warns on Ctrl+Tab in web and stays hidden in Desktop Electron', async () => {
    await open('shortcuts');
    await record('Cycle thinking', 'Tab', { ctrlKey: true });
    await inRow('Cycle thinking', 'Save changes');
    expect(wholePage.text()).toContain('This shortcut can conflict with browser defaults.');

    const win = window as unknown as { __PICHAMBER_ELECTRON__?: { runtime: string } };
    win.__PICHAMBER_ELECTRON__ = { runtime: 'electron' };
    try {
      await record('Cycle thinking', 'Tab', { ctrlKey: true, shiftKey: true });
      await inRow('Cycle thinking', 'Save changes');
      expect(wholePage.text()).not.toContain('This shortcut can conflict with browser defaults.');
    } finally {
      delete win.__PICHAMBER_ELECTRON__;
    }
  });

  test('Ctrl+[ detects conflict with Cycle favorite model backward on non-macOS', async () => {
    await open('shortcuts');
    await record('Focus input', '[', { ctrlKey: true });
    await inRow('Focus input', 'Save changes');
    const asks = wholePage.select('[role=alert]').map((alert) => alert.textContent);
    expect(asks[0]).toContain('is already used by "Cycle favorite model backward"');
  });

  test('a command trigger is saved once it can be used', async () => {
    await open('shortcuts');
    const saved = () => useUIStore.getState().commandTriggers.map(({ label, command, args, combo }) => [label, command, args ?? '', combo ?? '']);
    await click('Add trigger');
    await wholePage.type('Trigger 1 label', 'Ship');
    expect([saved(), wholePage.text().includes('A trigger is saved once')]).toEqual([[], true]);
    await wholePage.type('Trigger 1 command', '/release');
    await wholePage.type('Trigger 1 arguments', 'patch');
    for (const [key, held] of [['g', {}], ['G', { shiftKey: true }], ['g', { ctrlKey: true, shiftKey: true }]] as const) await wholePage.press('Trigger 1 keybinding', key, held);
    expect([saved(), wholePage.text().includes('A trigger is saved once')]).toEqual([[['Ship', 'release', 'patch', 'mod+shift+g']], false]);
    await wholePage.press('Trigger 1 keybinding', 'Tab');
    await wholePage.press('Trigger 1 keybinding', 'Backspace');
    expect(saved()).toEqual([['Ship', 'release', 'patch', '']]);
    await click('Add trigger');
    // Another device adds one: the half-written row gives way to it.
    const [first] = useUIStore.getState().commandTriggers;
    await settle(() => useUIStore.setState({ commandTriggers: [first, { id: 'b', label: 'Test', command: 'test' }] }));
    expect([wholePage.find('Trigger 1 label').value, wholePage.find('Trigger 2 label').value]).toEqual(['Ship', 'Test']);
    await click('Remove trigger 1');
    await click('Remove trigger 1');
    expect([saved(), wholePage.text().includes('No command triggers yet.')]).toEqual([[], true]);
  });
});

describe('Notifications', () => {
  const permission = (now: string, answer = now) => {
    const api = { permission: now, requestPermission: async () => { api.permission = answer; return answer; } };
    setGlobal('Notification', api);
    return api;
  };

  test.each([
    ['granted', true, []],
    ['denied', false, ['Notification permission denied']],
  ])('a browser asks once: %s', async (answer, isEnabled, says) => {
    permission('default', answer);
    useUIStore.setState({ nativeNotificationsEnabled: false });
    await open('notifications');
    await click('Enable notifications');
    expect([useUIStore.getState().nativeNotificationsEnabled, [...new Set(toasts)]]).toEqual([isEnabled, says]);
    expect(wholePage.has('Notify when work fails')).toBe(isEnabled);
    if (!isEnabled) return;
    await click('Send test notification');
    expect([computer.notified, toasts.at(-1)]).toEqual([1, 'Test notification sent successfully']);
  });
});
