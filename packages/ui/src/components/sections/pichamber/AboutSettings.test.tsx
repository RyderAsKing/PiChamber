import { beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { UpdateInfo } from '@/lib/desktop';

let localDesktop = false;
let electronShell = false;
let capacitorApp = false;

type MockUpdateState = {
  info: UpdateInfo | null;
  serverInfo: UpdateInfo | null;
  checking: boolean;
  available: boolean;
  error: string | null;
  lastChecked: number | null;
  downloading: boolean;
  downloaded: boolean;
  progress: null;
  runtimeType: 'desktop' | 'web' | 'mobile' | null;
  checkForUpdates: () => Promise<number | null>;
  downloadUpdate: () => Promise<void>;
  restartToUpdate: () => Promise<void>;
};

let updateState: MockUpdateState;

const resetUpdateState = () => {
  updateState = {
    info: null,
    serverInfo: null,
    checking: false,
    available: false,
    error: null,
    lastChecked: null,
    downloading: false,
    downloaded: false,
    progress: null,
    runtimeType: 'web',
    checkForUpdates: async () => null,
    downloadUpdate: async () => {},
    restartToUpdate: async () => {},
  };
};

mock.module('@/stores/useUpdateStore', () => ({
  useUpdateStore: Object.assign(
    (selector: (state: MockUpdateState) => unknown) => selector(updateState),
    { getState: () => updateState },
  ),
}));

mock.module('@/lib/desktop', () => ({
  isDesktopLocalOriginActive: () => localDesktop,
  isDesktopShell: () => electronShell,
  isElectronShell: () => electronShell,
  isWebRuntime: () => !electronShell && !capacitorApp,
  checkForDesktopUpdates: async () => null,
  downloadDesktopUpdate: async () => false,
  restartToApplyUpdate: async () => false,
}));

mock.module('@/lib/platform', () => ({
  getClientPlatform: () => (capacitorApp ? 'android' : 'web'),
  isCapacitorApp: () => capacitorApp,
  isIPadApp: () => false,
  isWindowsArm64: () => false,
}));

mock.module('@/lib/system-info', () => ({
  fetchSystemInfo: async () => ({ pichamberVersion: '1.1.3', offlineMode: true }),
  resetSystemInfoCache: () => {},
}));

mock.module('@/components/ui/UpdateDialog', () => ({
  UpdateDialog: () => null,
}));

mock.module('./InstanceServiceUrls', () => ({
  InstanceServiceUrls: () => null,
}));

mock.module('./UpdateChannelSettings', () => ({
  UpdateChannelSettings: () => null,
}));

mock.module('./DiagnosticsSection', () => ({
  DiagnosticsSection: () => null,
}));

const { AboutSettings } = await import('./AboutSettings');

describe('AboutSettings offline state', () => {
  beforeEach(() => {
    localDesktop = false;
    electronShell = false;
    capacitorApp = false;
    resetUpdateState();
  });

  test('shows Offline mode instead of Up to date or Check failed on single-version runtime', () => {
    updateState.info = { available: false, offline: true, currentVersion: '1.1.3' };
    updateState.lastChecked = Date.now();

    const markup = renderToStaticMarkup(<AboutSettings />);

    expect(markup).toContain('Offline mode');
    expect(markup).not.toContain('Up to date');
    expect(markup).not.toContain('Check failed');
    expect(markup).toContain('disabled=""');
    expect(markup).toContain('Check for updates</button>');
  });

  test('shows Offline mode when remote server reports offline mode', () => {
    electronShell = true;
    localDesktop = false;
    updateState.info = { available: false, currentVersion: '1.2.0' };
    updateState.serverInfo = { available: false, offline: true, currentVersion: '1.1.3' };
    updateState.lastChecked = Date.now();

    const markup = renderToStaticMarkup(<AboutSettings />);

    expect(markup).toContain('Offline mode');
    expect(markup).not.toContain('Up to date');
    expect(markup).not.toContain('Check failed');
  });

  test('still shows Up to date when online check completes with no update', () => {
    updateState.info = { available: false, currentVersion: '1.1.3' };
    updateState.lastChecked = Date.now();

    const markup = renderToStaticMarkup(<AboutSettings />);

    expect(markup).toContain('Up to date');
    expect(markup).not.toContain('Offline mode');
  });
});
