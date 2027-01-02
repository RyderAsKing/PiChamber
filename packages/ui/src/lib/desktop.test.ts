import { setGlobal, settle } from '@/test-kit/page';
import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as desktop from './desktop';
import { subscribeToDesktopMenuEvents } from './desktopMenuEvents';
import { switchRuntimeEndpoint } from './runtime-switch';

const LOCAL = 'http://127.0.0.1:4020';
let asked: Array<[string, unknown]>;
let answer: (command: string) => unknown;
const listeners = new Map<string, (event: { payload?: unknown }) => void>();
const tell = (event: string, payload?: unknown) => listeners.get(`pichamber:${event}`)?.({ payload });
const bridge = {
  invoke: async (command: string, args: unknown) => { asked.push([command, args]); return answer(command); },
  listen: async (event: string, listener: (event: { payload?: unknown }) => void) => {
    listeners.set(event, listener);
    return () => { listeners.delete(event); };
  },
  openDialog: async () => answer('dialog'),
  grantFileAccess: async () => answer('grant'),
};
const page = window as unknown as Record<string, unknown>;
const app = (platform: string | null) => Object.assign(page, {
  __PICHAMBER_ELECTRON__: platform ? { runtime: 'electron' } : undefined,
  __PICHAMBER_DESKTOP__: platform ? bridge : undefined,
  __PICHAMBER_PLATFORM__: platform ?? undefined,
});

beforeEach(async () => {
  spyOn(console, 'warn').mockImplementation(() => {});
  asked = [];
  answer = () => undefined;
  app('linux');
  await settle(() => switchRuntimeEndpoint({ apiBaseUrl: LOCAL, runtimeKey: 'local' }));
});

describe('the app\'s settings', () => {
  test.each([
    ['launch_at_login', desktop.getDesktopLaunchAtLogin, desktop.setDesktopLaunchAtLogin, false],
    ['minimize_to_tray', desktop.getDesktopMinimizeToTray, desktop.setDesktopMinimizeToTray, false],
    ['close_to_tray', desktop.getDesktopCloseToTray, desktop.setDesktopCloseToTray, false],
    ['keep_awake', desktop.getDesktopKeepAwake, desktop.setDesktopKeepAwake, true],
    ['process_performance_recording', desktop.getDesktopProcessPerformanceRecording, desktop.setDesktopProcessPerformanceRecording, true],
  ] as const)('%s is read and changed, and unknown without a full answer', async (name, read, change, tellsIfActive) => {
    const status = { supported: true, enabled: true, ...(tellsIfActive ? { active: false } : {}) };
    answer = () => status;
    expect([await read(), await change(false)]).toEqual([status, status]);
    expect(asked).toEqual([[`desktop_get_${name}`, {}], [`desktop_set_${name}`, { enabled: false }]]);
    for (const missing of Object.keys(status)) {
      answer = () => ({ ...status, [missing]: undefined });
      expect([await read(), await change(true)]).toEqual([null, null]);
    }
    answer = () => { throw new Error('no'); };
    expect(await read()).toBeNull();
    app(null);
    expect(await read()).toBeNull();
  });

  test('follow release candidates only when the app says so', async () => {
    answer = () => 'rc';
    expect([await desktop.getDesktopUpdateChannel(), await desktop.setDesktopUpdateChannel('rc')]).toEqual(['rc', 'rc']);
    answer = () => 'nightly';
    expect(await desktop.getDesktopUpdateChannel()).toBe('stable');
    await expect(desktop.setDesktopUpdateChannel('stable')).rejects.toThrow('Unable to save');
    app(null);
    expect(await desktop.getDesktopUpdateChannel()).toBe('stable');
    await expect(desktop.setDesktopUpdateChannel('rc')).rejects.toThrow('unavailable');
  });
});

test.each([['linux', true, false], ['win32', true, false], ['darwin', false, false], [null, false, true]])('on %s, draws its own window frame: %p, is a browser: %p', (platform, frameless, browser) => {
  app(platform);
  expect([desktop.usesFramelessElectronChrome(), desktop.isBrowserClientRuntime('web')]).toEqual([frameless, browser]);
  expect(desktop.isBrowserClientRuntime('desktop')).toBe(false);
});

describe('files on this computer', () => {
  test.each([
    ['another server', () => switchRuntimeEndpoint({ apiBaseUrl: 'https://pi.example', runtimeKey: 'host:box' })],
    ['a browser', () => app(null)],
  ])('are out of reach from %s', async (_, move) => {
    answer = () => '/home/me';
    page.__PICHAMBER_LOCAL_ORIGIN__ = LOCAL;
    await settle(move);
    asked = [];
    expect((await desktop.requestDirectoryAccess('')).success).toBe(false);
    expect((await desktop.requestFileAccess()).success).toBe(false);
    expect((await desktop.requestExistingFileAccess('/a')).success).toBe(false);
    expect([await desktop.openDesktopPath('/a'), await desktop.revealDesktopPath('/a'), await desktop.openDesktopFileInApp('/a', 'code', 'Code')]).toEqual([false, false, false]);
    expect(asked).toEqual([]);
  });

  test('are picked, with the app\'s permission for one outside a project', async () => {
    answer = () => '/home/me/code';
    expect(await desktop.requestDirectoryAccess('')).toEqual({ success: true, path: '/home/me/code' });
    answer = () => ({ path: '/tmp/a.txt', outsideFileGrant: 'grant-1' });
    expect(await desktop.requestFileAccess()).toEqual({ success: true, path: '/tmp/a.txt', outsideFileGrant: 'grant-1' });
    expect(await desktop.requestExistingFileAccess(' /tmp/a.txt ')).toEqual({ success: true, path: '/tmp/a.txt', outsideFileGrant: 'grant-1' });
    answer = () => ({ path: '/tmp/a.txt' });
    expect((await desktop.requestExistingFileAccess('/tmp/a.txt')).error).toBe('File access was not granted');
    answer = () => null;
    expect([(await desktop.requestDirectoryAccess('')).error, (await desktop.requestFileAccess()).error]).toEqual(['Directory selection cancelled', 'File selection cancelled']);
  });

  test('need no permission once the server opens them by itself', async () => {
    const { ensureOutsideFileGrantForDesktop, getOutsideFileGrant, readFileState } = await import('./outsideFileGrants');
    let status = 400;
    setGlobal('fetch', async () => Response.json({ exists: true }, { status }));
    answer = () => ({ path: '/shared/a.txt', outsideFileGrant: 'grant-1' });
    await ensureOutsideFileGrantForDesktop('/shared/a.txt', '/repo');
    expect([await readFileState('/shared/a.txt', '/repo'), getOutsideFileGrant('/shared/a.txt')]).toEqual(['unavailable', 'grant-1']);
    status = 200;
    expect([await readFileState('/shared/a.txt', '/repo'), getOutsideFileGrant('/shared/a.txt')]).toEqual(['exists', undefined]);
  });

  test('session grants clear without removing desktop grants', async () => {
    const { ensureOutsideFileGrant, ensureOutsideFileGrantForDesktop, clearSessionOutsideFileGrants, getOutsideFileGrant } = await import('./outsideFileGrants');
    const { useFilesViewTabsStore } = await import('@/stores/useFilesViewTabsStore');
    useFilesViewTabsStore.getState().setOutsideWorkspace('/repo', true);
    setGlobal('fetch', async (input: RequestInfo | URL) => Response.json(
      String(input).includes('/api/fs/grant')
        ? { path: '/shared/a.txt', outsideFileGrant: 'grant-session' }
        : { exists: true },
    ));
    await ensureOutsideFileGrant('/shared/a.txt');
    expect(getOutsideFileGrant('/shared/a.txt')).toBe('grant-session');
    answer = () => ({ path: '/shared/a.txt', outsideFileGrant: 'grant-desktop' });
    await ensureOutsideFileGrantForDesktop('/shared/a.txt', '/repo');
    expect(getOutsideFileGrant('/shared/a.txt')).toBe('grant-session');
    clearSessionOutsideFileGrants();
    expect(getOutsideFileGrant('/shared/a.txt')).toBe('grant-desktop');
    useFilesViewTabsStore.getState().clearOutsideWorkspace();
  });

  test('a grant response that arrives after clearing is ignored', async () => {
    const { ensureOutsideFileGrant, clearSessionOutsideFileGrants, getOutsideFileGrant } = await import('./outsideFileGrants');
    let release!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    setGlobal('fetch', () => pending);
    const request = ensureOutsideFileGrant('/shared/late.txt');
    clearSessionOutsideFileGrants();
    release(Response.json({ path: '/shared/late.txt', outsideFileGrant: 'grant-late' }));
    expect(await request).toBeUndefined();
    expect(getOutsideFileGrant('/shared/late.txt')).toBeUndefined();
  });

  test('open in their folder, or by themselves when that fails', async () => {
    answer = (command) => { if (command === 'desktop_reveal_path') throw new Error('no file manager'); };
    expect(await desktop.revealDesktopPath(' /a ')).toBe(true);
    expect(asked).toEqual([['desktop_reveal_path', { path: '/a' }], ['desktop_open_path', { path: '/a', app: undefined }]]);
  });

  test('list the apps that can open them', async () => {
    answer = () => ({ apps: [{ name: 'Code', iconDataUrl: 'data:x' }, { name: 'Vim' }, { name: '' }, null], hasCache: true, isCacheStale: true });
    expect(await desktop.fetchDesktopInstalledApps(['Code'])).toEqual({ apps: [{ name: 'Code', iconDataUrl: 'data:x' }, { name: 'Vim', iconDataUrl: null }], success: true, hasCache: true, isCacheStale: true });
    answer = () => ({ supported: false });
    expect(await desktop.fetchDesktopInstalledApps(['Code'])).toMatchObject({ apps: [], success: true });
    answer = () => 'nonsense';
    expect(await desktop.fetchDesktopInstalledApps(['Code'])).toMatchObject({ apps: [], success: false });
  });
});

test('an update reports how far it is, until it is in', async () => {
  const seen: unknown[] = [];
  answer = () => {
    tell('update-progress', { event: 'Started', data: { contentLength: 10 } });
    tell('update-progress', { event: 'Progress', data: { downloaded: 4 } });
    tell('update-progress', 'nonsense');
    tell('update-progress', { event: 'Finished' });
  };
  expect(await desktop.downloadDesktopUpdate((progress) => seen.push(progress))).toBe(true);
  expect(seen).toEqual([{ downloaded: 0, total: 10 }, { downloaded: 4, total: 10 }, { downloaded: 4, total: 10 }]);
  answer = () => { throw new Error('disk full'); };
  await expect(desktop.downloadDesktopUpdate(() => {})).rejects.toThrow('disk full');
  expect(listeners.size).toBe(0);
});

test('the app\'s menu reaches the page until it stops listening', async () => {
  const heard: string[] = [];
  const stop = await subscribeToDesktopMenuEvents(bridge as never, {
    onAction: (action) => heard.push(action), onCheckForUpdates: () => heard.push('updates'), onOpenMiniChat: () => heard.push('mini'),
  });
  tell('menu-action', 'settings');
  tell('menu-action', { invalid: true });
  tell('check-for-updates');
  tell('open-mini-chat');
  expect(heard).toEqual(['settings', 'updates', 'mini']);
  stop();
  expect(listeners.size).toBe(0);
});
