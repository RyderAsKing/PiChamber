import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createWindowTargetRegistry,
  normalizeDirectoryKey,
  normalizeHostKey,
  selectNotificationTargetWindow,
} from './notification-window-routing.mjs';

const makeWindow = ({
  id,
  webContentsId = id * 10,
  hostKey = '',
  visible = true,
  destroyed = false,
  isMiniChat = false,
} = {}) => ({
  id,
  webContents: { id: webContentsId },
  __ocRuntimeConfig: { apiBaseUrl: hostKey },
  __ocMiniChat: isMiniChat,
  isDestroyed: () => destroyed,
  isVisible: () => visible,
});

test('normalizeHostKey normalizes URL origins and non-URL host ids', () => {
  assert.equal(normalizeHostKey('HTTP://127.0.0.1:3902/api/pi'), 'http://127.0.0.1:3902');
  assert.equal(normalizeHostKey('https://HOST.Example:443/sub'), 'https://host.example');
  assert.equal(normalizeHostKey('Relay-Host-1'), 'relay-host-1');
  assert.equal(normalizeHostKey('   '), '');
});

test('normalizeDirectoryKey handles trailing slashes and platform casing', () => {
  assert.equal(normalizeDirectoryKey('/home/user/repo///', 'linux'), '/home/user/repo');
  assert.equal(normalizeDirectoryKey('/', 'linux'), '/');
  assert.equal(normalizeDirectoryKey('C:\\Code\\App\\', 'win32'), 'c:/code/app');
  assert.equal(normalizeDirectoryKey('C:\\', 'win32'), 'c:/');
});

test('registry stores, updates, removes, and cleans up entries by webContentsId', () => {
  const registry = createWindowTargetRegistry({ platform: 'linux' });
  registry.set(10, { sessionId: 's1', directory: '/repo/a/', hostKey: 'http://127.0.0.1:3902/' });
  assert.equal(registry.size(), 1);
  assert.deepEqual(registry.get(10), {
    sessionId: 's1',
    directory: '/repo/a',
    hostKey: 'http://127.0.0.1:3902',
    isMiniChat: false,
  });

  registry.set(10, { sessionId: 's2', directory: '/repo/b', hostKey: 'http://127.0.0.1:3902', isMiniChat: true });
  assert.equal(registry.get(10)?.sessionId, 's2');
  assert.equal(registry.get(10)?.isMiniChat, true);

  assert.equal(registry.remove(10), true);
  assert.equal(registry.get(10), undefined);
  assert.equal(registry.size(), 0);
});

test('tier 1: routes to window matching hostKey and sessionId over main window', () => {
  const registry = createWindowTargetRegistry({ platform: 'linux' });
  const main = makeWindow({ id: 1, hostKey: 'http://127.0.0.1:3902' });
  const secondary = makeWindow({ id: 2, hostKey: 'http://127.0.0.1:3902' });
  registry.set(10, { sessionId: 's-other', directory: '/repo/a', hostKey: 'http://127.0.0.1:3902' });
  registry.set(20, { sessionId: 's-target', directory: '/repo/b', hostKey: 'http://127.0.0.1:3902' });

  const result = selectNotificationTargetWindow({
    windows: [main, secondary],
    targetRegistry: registry,
    mainWindowId: 1,
    lastFocusedWindowId: 1,
    sessionId: 's-target',
    directory: '/repo/a',
    hostKey: 'http://127.0.0.1:3902',
    platform: 'linux',
  });

  assert.equal(result?.window, secondary);
  assert.equal(result?.reason, 'session');
  assert.equal(result?.emitSession, true);
});

test('tier 1: prefers matching mini-chat window when it still holds the session', () => {
  const registry = createWindowTargetRegistry({ platform: 'linux' });
  const main = makeWindow({ id: 1, hostKey: 'http://127.0.0.1:3902' });
  const miniChat = makeWindow({ id: 3, hostKey: 'http://127.0.0.1:3902', isMiniChat: true });
  registry.set(10, { sessionId: 's-target', directory: '/repo/a', hostKey: 'http://127.0.0.1:3902' });
  registry.set(30, { sessionId: 's-target', directory: '/repo/a', hostKey: 'http://127.0.0.1:3902', isMiniChat: true });

  const miniChatWindowsBySession = new Map([
    ['http://127.0.0.1:3902\ns-target', miniChat],
  ]);

  const result = selectNotificationTargetWindow({
    windows: [main, miniChat],
    targetRegistry: registry,
    miniChatWindowsBySession,
    mainWindowId: 1,
    sessionId: 's-target',
    directory: '/repo/a',
    hostKey: 'http://127.0.0.1:3902',
    platform: 'linux',
  });

  assert.equal(result?.window, miniChat);
  assert.equal(result?.reason, 'session');
  assert.equal(result?.emitSession, true);
});

test('tier 1: skips mini-chat that switched in place to a different session', () => {
  const registry = createWindowTargetRegistry({ platform: 'linux' });
  const main = makeWindow({ id: 1, hostKey: 'http://127.0.0.1:3902' });
  const miniChat = makeWindow({ id: 3, hostKey: 'http://127.0.0.1:3902', isMiniChat: true });
  registry.set(10, { sessionId: 's-home', directory: '/repo/a', hostKey: 'http://127.0.0.1:3902' });
  registry.set(30, { sessionId: 's-moved-on', directory: '/repo/z', hostKey: 'http://127.0.0.1:3902', isMiniChat: true });

  const miniChatWindowsBySession = new Map([
    ['http://127.0.0.1:3902\ns-target', miniChat],
  ]);

  const result = selectNotificationTargetWindow({
    windows: [main, miniChat],
    targetRegistry: registry,
    miniChatWindowsBySession,
    mainWindowId: 1,
    sessionId: 's-target',
    directory: '/repo/a',
    hostKey: 'http://127.0.0.1:3902',
    platform: 'linux',
  });

  assert.equal(result?.window, main);
  assert.equal(result?.reason, 'directory');
});

test('tier 2: routes to window matching hostKey and directory (Windows case-insensitive)', () => {
  const registry = createWindowTargetRegistry({ platform: 'win32' });
  const main = makeWindow({ id: 1, hostKey: 'http://127.0.0.1:3902' });
  const projectWin = makeWindow({ id: 2, hostKey: 'http://127.0.0.1:3902' });
  registry.set(10, { sessionId: 's1', directory: 'C:\\Work\\Other', hostKey: 'http://127.0.0.1:3902' });
  registry.set(20, { sessionId: 's2', directory: 'C:\\Work\\Target\\', hostKey: 'http://127.0.0.1:3902' });

  const result = selectNotificationTargetWindow({
    windows: [main, projectWin],
    targetRegistry: registry,
    mainWindowId: 1,
    lastFocusedWindowId: 1,
    sessionId: 's-new',
    directory: 'c:/work/target',
    hostKey: 'http://127.0.0.1:3902',
    platform: 'win32',
  });

  assert.equal(result?.window, projectWin);
  assert.equal(result?.reason, 'directory');
  assert.equal(result?.emitSession, true);
});

test('tier 2: prefers non-mini-chat window on directory fallback', () => {
  const registry = createWindowTargetRegistry({ platform: 'linux' });
  const fullWin = makeWindow({ id: 2, hostKey: 'http://127.0.0.1:3902' });
  const miniChat = makeWindow({ id: 3, hostKey: 'http://127.0.0.1:3902', isMiniChat: true });
  registry.set(20, { sessionId: 's-other', directory: '/repo/shared', hostKey: 'http://127.0.0.1:3902' });
  registry.set(30, { sessionId: 's-mini', directory: '/repo/shared', hostKey: 'http://127.0.0.1:3902', isMiniChat: true });

  const result = selectNotificationTargetWindow({
    windows: [miniChat, fullWin],
    targetRegistry: registry,
    lastFocusedWindowId: 3,
    sessionId: 's-new',
    directory: '/repo/shared',
    hostKey: 'http://127.0.0.1:3902',
    platform: 'linux',
  });

  assert.equal(result?.window, fullWin);
  assert.equal(result?.reason, 'directory');
});

test('leaves a mini chat on its own session when only it matches the directory', () => {
  const registry = createWindowTargetRegistry({ platform: 'linux' });
  const main = makeWindow({ id: 1, hostKey: 'http://127.0.0.1:3902' });
  const miniChat = makeWindow({ id: 2, hostKey: 'http://127.0.0.1:3902', isMiniChat: true });
  registry.set(10, { sessionId: 's-main', directory: '/repo/a', hostKey: 'http://127.0.0.1:3902' });
  registry.set(20, { sessionId: 's-mini', directory: '/repo/b', hostKey: 'http://127.0.0.1:3902', isMiniChat: true });

  const result = selectNotificationTargetWindow({
    windows: [main, miniChat],
    targetRegistry: registry,
    mainWindowId: 1,
    lastFocusedWindowId: 2,
    sessionId: 's-new',
    directory: '/repo/b',
    hostKey: 'http://127.0.0.1:3902',
    platform: 'linux',
  });

  assert.equal(result?.window, main);
  assert.equal(result?.emitSession, true);
});

test('tier 3: isolates hosts and picks last-active window on matching host', () => {
  const registry = createWindowTargetRegistry({ platform: 'linux' });
  const remoteMain = makeWindow({ id: 1, hostKey: 'https://remote.example' });
  const localWin = makeWindow({ id: 2, hostKey: 'http://127.0.0.1:3902' });
  registry.set(10, { sessionId: 's-target', directory: '/repo/a', hostKey: 'https://remote.example' });
  registry.set(20, { sessionId: 's-different', directory: '/repo/b', hostKey: 'http://127.0.0.1:3902' });

  const result = selectNotificationTargetWindow({
    windows: [remoteMain, localWin],
    targetRegistry: registry,
    mainWindowId: 1,
    lastFocusedWindowId: 1,
    sessionId: 's-target',
    directory: '/repo/a',
    hostKey: 'http://127.0.0.1:3902',
    platform: 'linux',
  });

  assert.equal(result?.window, localWin);
  assert.equal(result?.reason, 'host');
  assert.equal(result?.emitSession, true);
});

test('tier 4: focuses fallback window without emitting cross-host sessionId', () => {
  const registry = createWindowTargetRegistry({ platform: 'linux' });
  const remoteMain = makeWindow({ id: 1, hostKey: 'https://remote.example' });
  registry.set(10, { sessionId: 's-remote', directory: '/repo/a', hostKey: 'https://remote.example' });

  const result = selectNotificationTargetWindow({
    windows: [remoteMain],
    targetRegistry: registry,
    mainWindowId: 1,
    sessionId: 's-local',
    directory: '/repo/a',
    hostKey: 'http://127.0.0.1:3902',
    platform: 'linux',
  });

  assert.equal(result?.window, remoteMain);
  assert.equal(result?.reason, 'fallback');
  assert.equal(result?.emitSession, false);
});

test('ignores destroyed windows and returns null when none are live', () => {
  const destroyed = makeWindow({ id: 1, hostKey: 'http://127.0.0.1:3902', destroyed: true });
  const hiddenLive = makeWindow({ id: 2, hostKey: 'http://127.0.0.1:3902', visible: false });

  assert.equal(
    selectNotificationTargetWindow({
      windows: [destroyed],
      sessionId: 's1',
      hostKey: 'http://127.0.0.1:3902',
    }),
    null,
  );

  const result = selectNotificationTargetWindow({
    windows: [destroyed, hiddenLive],
    mainWindowId: 1,
    sessionId: 's1',
    hostKey: 'http://127.0.0.1:3902',
  });
  assert.equal(result?.window, hiddenLive);
  assert.equal(result?.reason, 'host');
  assert.equal(result?.emitSession, true);
});

test('prefers lastFocusedWindowId over mainWindowId when multiple windows match the host', () => {
  const main = makeWindow({ id: 1, hostKey: 'http://127.0.0.1:3902' });
  const secondary = makeWindow({ id: 2, hostKey: 'http://127.0.0.1:3902' });

  const result = selectNotificationTargetWindow({
    windows: [main, secondary],
    mainWindowId: 1,
    lastFocusedWindowId: 2,
    sessionId: 's-missing',
    hostKey: 'http://127.0.0.1:3902',
  });

  assert.equal(result?.window, secondary);
  assert.equal(result?.reason, 'host');
});

test('falls back from empty relayHostId to apiBaseUrl when determining window host', () => {
  const main = {
    ...makeWindow({ id: 1 }),
    __ocRuntimeConfig: { relayHostId: '', apiBaseUrl: 'http://127.0.0.1:3902' },
  };

  const result = selectNotificationTargetWindow({
    windows: [main],
    mainWindowId: 1,
    sessionId: 's1',
    hostKey: 'http://127.0.0.1:3902',
  });

  assert.equal(result?.window, main);
  assert.equal(result?.reason, 'host');
  assert.equal(result?.emitSession, true);
});

test('focuses without emitting session when target host is known and fallback window host is unknown', () => {
  const unknownWin = makeWindow({ id: 1 });

  const result = selectNotificationTargetWindow({
    windows: [unknownWin],
    mainWindowId: 1,
    sessionId: 's1',
    hostKey: 'http://host-a:3902',
  });

  assert.equal(result?.window, unknownWin);
  assert.equal(result?.reason, 'fallback');
  assert.equal(result?.emitSession, false);
});

test('skips mini-chat creation entry after explicit clear to draft', () => {
  const registry = createWindowTargetRegistry();
  const miniCleared = makeWindow({ id: 2, webContentsId: 20, __ocMiniChat: true, hostKey: 'http://host-a:3902' });
  const main = makeWindow({ id: 1, webContentsId: 10, hostKey: 'http://host-a:3902' });
  registry.set(20, { sessionId: '', directory: '/proj', hostKey: 'http://host-a:3902', isMiniChat: true });

  const miniMap = new Map([['http://host-a:3902\ns1', miniCleared]]);

  const result = selectNotificationTargetWindow({
    windows: [main, miniCleared],
    targetRegistry: registry,
    miniChatWindowsBySession: miniMap,
    mainWindowId: 1,
    sessionId: 's1',
    hostKey: 'http://host-a:3902',
  });

  assert.equal(result?.window, main);
  assert.equal(result?.reason, 'host');
  assert.equal(result?.emitSession, true);
});

test('skips mini-chat creation entry when live registry host changed', () => {
  const registry = createWindowTargetRegistry();
  const miniMoved = makeWindow({ id: 3, webContentsId: 30, __ocMiniChat: true, hostKey: 'http://host-b:3902' });
  const main = makeWindow({ id: 1, webContentsId: 10, hostKey: 'http://host-a:3902' });
  registry.set(30, { sessionId: 's1', directory: '/proj', hostKey: 'http://host-b:3902', isMiniChat: true });

  const miniMap = new Map([['http://host-a:3902\ns1', miniMoved]]);

  const result = selectNotificationTargetWindow({
    windows: [main, miniMoved],
    targetRegistry: registry,
    miniChatWindowsBySession: miniMap,
    mainWindowId: 1,
    sessionId: 's1',
    hostKey: 'http://host-a:3902',
  });

  assert.equal(result?.window, main);
  assert.equal(result?.reason, 'host');
  assert.equal(result?.emitSession, true);
});
