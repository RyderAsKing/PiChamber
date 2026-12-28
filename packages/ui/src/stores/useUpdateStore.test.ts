import '@/test-kit/dom';
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const requestedUrls: string[] = [];
let localDesktop = false;
let capacitorApp = false;
let desktopCheckCalls = 0;
let desktopOffline = false;
let serverOffline = false;
// When set, fetches wait on it, so a test can hold one check in flight.
let fetchGate: Promise<void> | null = null;

mock.module('@/lib/device', () => ({
  getDeviceInfo: () => ({ deviceType: 'desktop' }),
}));

mock.module('@/lib/platform', () => ({
  getClientPlatform: () => 'web',
  isCapacitorApp: () => capacitorApp,
}));

mock.module('@/lib/desktop', () => ({
  checkForDesktopUpdates: async () => {
    desktopCheckCalls += 1;
    if (desktopOffline) {
      return {
        available: false,
        offline: true,
        currentVersion: '1.2.0',
      };
    }
    return {
      available: false,
      currentVersion: '1.2.0',
    };
  },
  downloadDesktopUpdate: async () => true,
  restartDesktopApp: async () => true,
  isDesktopLocalOriginActive: () => localDesktop,
  isDesktopShell: () => !capacitorApp,
}));

type RuntimeChange = { runtimeKey: string; previousRuntimeKey: string };
let runtimeChanged: ((detail: RuntimeChange) => void) | null = null;

mock.module('@/lib/runtime-switch', () => ({
  subscribeRuntimeEndpointChanged: (callback: (detail: RuntimeChange) => void) => {
    runtimeChanged = callback;
    return () => {};
  },
}));

mock.module('@/lib/runtime-fetch', () => ({
  runtimeFetch: async (url: string) => {
    requestedUrls.push(url);
    const gate = fetchGate;
    if (gate) await gate;
    if (serverOffline) {
      return new Response(JSON.stringify({ offline: true }), { status: 200 });
    }
    const isMobileAppCheck = url.includes('appType=mobile-capacitor');
    const isRcAppCheck = isMobileAppCheck && url.includes('channel=rc');
    return new Response(JSON.stringify({
      available: !isMobileAppCheck || isRcAppCheck,
      currentVersion: isMobileAppCheck ? '1.1.0' : '1.0.0',
      version: isRcAppCheck ? '1.2.0-rc.1' : '1.1.0',
      channel: isRcAppCheck ? 'rc' : 'stable',
      nextSuggestedCheckInSec: 3600,
    }), { status: 200 });
  },
}));

const { useUpdateStore } = await import('./useUpdateStore');

describe('useUpdateStore remote Electron checks', () => {
  beforeEach(() => {
    requestedUrls.length = 0;
    localDesktop = false;
    capacitorApp = false;
    desktopCheckCalls = 0;
    desktopOffline = false;
    serverOffline = false;
    useUpdateStore.getState().reset();
  });

  test('keeps client and connected-server update results separate', async () => {
    await useUpdateStore.getState().checkForUpdates();

    const state = useUpdateStore.getState();

    expect(state.info).toMatchObject({ available: false, currentVersion: '1.2.0' });
    expect(state.serverInfo).toMatchObject({
      available: true,
      currentVersion: '1.0.0',
      version: '1.1.0',
    });
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain('appType=web');
    expect(requestedUrls[0]).toContain('instanceMode=unknown');
    expect(requestedUrls[0]).not.toContain('currentVersion=');
  });

  test('keeps the single desktop updater result on the local instance', async () => {
    localDesktop = true;

    await useUpdateStore.getState().checkForUpdates();

    const state = useUpdateStore.getState();
    expect(state.info).toMatchObject({ available: false, currentVersion: '1.2.0' });
    expect(state.serverInfo).toBeNull();
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain('appType=desktop-electron');
    expect(requestedUrls[0]).toContain('instanceMode=local');
  });
});

describe('useUpdateStore native mobile checks', () => {
  beforeEach(() => {
    requestedUrls.length = 0;
    localDesktop = false;
    capacitorApp = true;
    localStorage.clear();
    useUpdateStore.getState().reset();
  });

  test('checks the app and its connected server separately', async () => {
    await useUpdateStore.getState().checkForUpdates();

    const state = useUpdateStore.getState();
    expect(state.runtimeType).toBe('mobile');
    expect(state.info).toMatchObject({ available: false, currentVersion: '1.1.0' });
    expect(state.serverInfo).toMatchObject({ available: true, currentVersion: '1.0.0', version: '1.1.0' });
    // The app toast keys off `available`, so a server update must not raise it.
    expect(state.available).toBe(false);

    expect(requestedUrls).toHaveLength(2);
    const appCheck = requestedUrls.find((url) => url.includes('appType=mobile-capacitor'));
    const serverCheck = requestedUrls.find((url) => url.includes('appType=web'));
    expect(appCheck).toBeDefined();
    expect(serverCheck).toBeDefined();
    expect(serverCheck).not.toContain('currentVersion=');
  });

  test("sends the app's own update channel, and none for the server check", async () => {
    localStorage.setItem('pichamber.mobileUpdateChannel', 'rc');
    await useUpdateStore.getState().checkForUpdates();

    const appCheck = requestedUrls.find((url) => url.includes('appType=mobile-capacitor'));
    const serverCheck = requestedUrls.find((url) => url.includes('appType=web'));
    expect(appCheck).toContain('channel=rc');
    // The server reads its own channel for web checks.
    expect(serverCheck).not.toContain('channel=');
  });

  test('drops a check that finishes after a newer one on another channel', async () => {
    localStorage.setItem('pichamber.mobileUpdateChannel', 'rc');
    let releaseRcCheck = () => {};
    fetchGate = new Promise<void>((resolve) => {
      releaseRcCheck = resolve;
    });
    try {
      const rcCheck = useUpdateStore.getState().checkForUpdates();
      fetchGate = null;
      localStorage.setItem('pichamber.mobileUpdateChannel', 'stable');
      useUpdateStore.getState().reset();
      await useUpdateStore.getState().checkForUpdates();
      releaseRcCheck();
      expect(await rcCheck).toBeNull();
    } finally {
      fetchGate = null;
    }

    const state = useUpdateStore.getState();
    expect(state.checking).toBe(false);
    expect(state.available).toBe(false);
    expect(state.info).toMatchObject({ channel: 'stable', version: '1.1.0' });
  });
});

describe('useUpdateStore server switches', () => {
  beforeEach(() => {
    requestedUrls.length = 0;
    localDesktop = false;
    capacitorApp = false;
    desktopCheckCalls = 0;
    desktopOffline = false;
    serverOffline = false;
    useUpdateStore.getState().reset();
  });

  test("drops the old server's result and its check in flight, and keeps the app's", async () => {
    await useUpdateStore.getState().checkForUpdates();
    expect(useUpdateStore.getState().serverInfo).not.toBeNull();

    let releaseOldCheck = () => {};
    fetchGate = new Promise<void>((resolve) => {
      releaseOldCheck = resolve;
    });
    const oldCheck = useUpdateStore.getState().checkForUpdates();
    fetchGate = null;
    runtimeChanged?.({ runtimeKey: 'server-b', previousRuntimeKey: 'server-a' });
    releaseOldCheck();
    expect(await oldCheck).toBeNull();

    const state = useUpdateStore.getState();
    expect(state.checking).toBe(false);
    expect(state.serverInfo).toBeNull();
    expect(state.lastChecked).toBeNull();
    // The remote desktop app's own updater result is not the server's.
    expect(state.info).toMatchObject({ currentVersion: '1.2.0' });
  });

  test('keeps results when only the route to the same server changes', async () => {
    await useUpdateStore.getState().checkForUpdates();
    runtimeChanged?.({ runtimeKey: 'server-a', previousRuntimeKey: 'server-a' });
    expect(useUpdateStore.getState().serverInfo).not.toBeNull();
  });
});

describe('useUpdateStore offline mode', () => {
  beforeEach(() => {
    requestedUrls.length = 0;
    desktopCheckCalls = 0;
    desktopOffline = false;
    localDesktop = false;
    capacitorApp = false;
    serverOffline = true;
    fetchGate = null;
    useUpdateStore.getState().reset();
  });

  test('starts desktop check in parallel with server check on online local desktop', async () => {
    localDesktop = true;
    serverOffline = false;
    let releaseFetch!: () => void;
    fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const pending = useUpdateStore.getState().checkForUpdates();
    await Promise.resolve();
    expect(desktopCheckCalls).toBe(1);

    releaseFetch();
    await pending;
    const state = useUpdateStore.getState();
    expect(state.info).toMatchObject({ available: false, currentVersion: '1.2.0' });
    expect(state.serverInfo).toBeNull();
  });

  test('marks local desktop update check offline when Electron or local server reports offline mode', async () => {
    localDesktop = true;
    desktopOffline = true;

    await useUpdateStore.getState().checkForUpdates();

    const state = useUpdateStore.getState();
    expect(desktopCheckCalls).toBe(1);
    expect(state.info).toMatchObject({ available: false, offline: true });
    expect(state.serverInfo).toBeNull();
  });

  test('keeps serverInfo offline on remote desktop while allowing client check', async () => {
    localDesktop = false;

    await useUpdateStore.getState().checkForUpdates();

    const state = useUpdateStore.getState();
    expect(desktopCheckCalls).toBe(1);
    expect(state.info).toMatchObject({ available: false, currentVersion: '1.2.0' });
    expect(state.serverInfo).toMatchObject({ available: false, offline: true });
  });

  test('clears a stale local desktop offline result when switching to a remote endpoint', async () => {
    localDesktop = true;
    await useUpdateStore.getState().checkForUpdates();
    expect(useUpdateStore.getState().info).toMatchObject({ available: false, offline: true });

    runtimeChanged?.({ runtimeKey: 'remote-server', previousRuntimeKey: 'local-server' });

    const state = useUpdateStore.getState();
    expect(state.info).toBeNull();
    expect(state.available).toBe(false);
    expect(state.serverInfo).toBeNull();
  });
});
