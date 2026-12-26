import { create } from 'zustand';
import type { UpdateInfo, UpdateProgress } from '@/lib/desktop';
import { getDeviceInfo } from '@/lib/device';
import {
  checkForDesktopUpdates,
  downloadDesktopUpdate,
  restartDesktopApp,
  isDesktopLocalOriginActive,
  isDesktopShell,
} from '@/lib/desktop';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { getClientPlatform, isCapacitorApp } from '@/lib/platform';
import { getMobileUpdateChannel, type UpdateChannel } from '@/lib/updateChannel';
import { errorMessage } from '@/lib/errorMessage';

declare const __APP_VERSION__: string | undefined;

const appVersion = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : undefined;

type ClientRuntime = 'desktop' | 'web' | 'mobile';

type UpdateState = {
  checking: boolean;
  available: boolean;
  downloading: boolean;
  downloaded: boolean;
  info: UpdateInfo | null;
  serverInfo: UpdateInfo | null;
  progress: UpdateProgress | null;
  error: string | null;
  runtimeType: ClientRuntime | null;
  lastChecked: number | null;
};

interface UpdateStore extends UpdateState {
  /** Resolves with the seconds the server suggests waiting before the next check. */
  checkForUpdates: () => Promise<number | null>;
  downloadUpdate: () => Promise<void>;
  restartToUpdate: () => Promise<void>;
  reset: () => void;
}

const ARCHITECTURES: Array<['arm64' | 'x64', RegExp]> = [
  ['arm64', /aarch64|arm64|armv|^arm$/],
  ['x64', /x86_64|x64|amd64|win64|^x86$/],
];

function detectArch(): 'arm64' | 'x64' | 'unknown' {
  const { userAgent, userAgentData } = navigator as Navigator & { userAgentData?: { architecture?: string } };
  for (const reported of [window.__PICHAMBER_ELECTRON__?.arch, userAgentData?.architecture, userAgent]) {
    const known = ARCHITECTURES.find(([, pattern]) => pattern.test(reported?.toLowerCase() ?? ''));
    if (known) return known[0];
  }
  return 'unknown';
}

function detectPlatform(): 'macos' | 'windows' | 'linux' | 'web' | 'android' | 'ios' {
  const clientPlatform = getClientPlatform();
  if (clientPlatform === 'android' || clientPlatform === 'ios') return clientPlatform;
  const platform = navigator.platform.toLowerCase();
  if (platform.includes('mac')) return 'macos';
  if (platform.includes('win')) return 'windows';
  if (platform.includes('linux')) return 'linux';
  return 'web';
}

const describeClient = (runtime: ClientRuntime): Record<string, string> => {
  const device = { deviceClass: getDeviceInfo().deviceType, arch: detectArch(), platform: detectPlatform() };
  if (runtime === 'desktop') {
    const instanceMode = isDesktopLocalOriginActive() ? 'local' : 'remote';
    return { ...device, appType: 'desktop-electron', instanceMode };
  }
  if (runtime === 'mobile') return { ...device, appType: 'mobile-capacitor', instanceMode: 'remote' };
  return { ...device, appType: 'web', instanceMode: 'unknown' };
};

async function checkForWebUpdates(
  runtime: ClientRuntime,
  // Only the mobile app sends a channel; the server reads its own for web checks.
  client: { currentVersion?: string; channel?: UpdateChannel } = {},
): Promise<UpdateInfo | null> {
  try {
    const params = new URLSearchParams(describeClient(runtime));
    for (const [name, value] of Object.entries(client)) {
      if (value) params.set(name, value);
    }
    const response = await runtimeFetch(`/api/pi/update-check?${params}`, {
      headers: { Accept: 'application/json' },
      // Background check — keep sockets free for interactive traffic at startup.
      priority: 'low',
    });

    if (!response.ok) {
      throw new Error(`Server responded with ${response.status}`);
    }

    const data = await response.json();
    if (data?.offline === true) {
      return {
        available: false,
        offline: true,
        currentVersion: typeof data.currentVersion === 'string' ? data.currentVersion : (client.currentVersion ?? 'unknown'),
      };
    }
    return {
      available: data.available ?? false,
      version: data.version,
      currentVersion: data.currentVersion ?? 'unknown',
      body: data.body,
      releaseUrl: data.releaseUrl,
      downloadUrl: data.downloadUrl,
      nextSuggestedCheckInSec:
        typeof data.nextSuggestedCheckInSec === 'number' && Number.isFinite(data.nextSuggestedCheckInSec)
          ? data.nextSuggestedCheckInSec
          : undefined,
      packageManager: data.packageManager,
      updateCommand: data.updateCommand,
      channel: data.channel === 'rc' ? 'rc' : 'stable',
    };
  } catch (error) {
    console.warn('Failed to check for updates:', error);
    return null;
  }
}

function detectRuntimeType(): ClientRuntime {
  if (isCapacitorApp()) return 'mobile';
  return isDesktopShell() ? 'desktop' : 'web';
}

type UpdateCheck = { info: UpdateInfo | null; serverInfo: UpdateInfo | null; nextCheckInSec?: number };

const checkRuntime = async (runtime: ClientRuntime): Promise<UpdateCheck> => {
  if (runtime === 'web') {
    const info = await checkForWebUpdates('web');
    return { info, serverInfo: null, nextCheckInSec: info?.nextSuggestedCheckInSec };
  }
  if (runtime === 'mobile') {
    // The native app bundle and the server it connects to are versioned
    // and updated independently, so each gets its own result. `available`
    // stays the app's: the app update toast keys off it.
    const [info, serverInfo] = await Promise.all([
      checkForWebUpdates('mobile', { currentVersion: appVersion, channel: getMobileUpdateChannel(appVersion) }),
      checkForWebUpdates('web'),
    ]);
    return { info, serverInfo, nextCheckInSec: info?.nextSuggestedCheckInSec ?? serverInfo?.nextSuggestedCheckInSec };
  }
  const isLocal = isDesktopLocalOriginActive();
  const [info, apiInfo] = await Promise.all([
    checkForDesktopUpdates().catch(() => null),
    isLocal ? checkForWebUpdates('desktop', { currentVersion: appVersion }) : checkForWebUpdates('web'),
  ]);
  if (isLocal && (info?.offline || apiInfo?.offline)) {
    return {
      info: {
        available: false,
        offline: true,
        currentVersion: appVersion ?? info?.currentVersion ?? apiInfo?.currentVersion ?? 'unknown',
      },
      serverInfo: null,
      nextCheckInSec: undefined,
    };
  }
  return { info, serverInfo: isLocal ? null : apiInfo, nextCheckInSec: apiInfo?.nextSuggestedCheckInSec };
};

const initialState: UpdateState = {
  checking: false,
  available: false,
  downloading: false,
  downloaded: false,
  info: null,
  serverInfo: null,
  progress: null,
  error: null,
  runtimeType: null,
  lastChecked: null,
};

// A channel change starts a new check while an older one may still be in
// flight; only the latest check (and nothing from before a reset) may land.
let checkGeneration = 0;

export const useUpdateStore = create<UpdateStore>()((set, get) => ({
  ...initialState,

  checkForUpdates: async () => {
    const runtimeType = detectRuntimeType();
    const generation = ++checkGeneration;
    set({ checking: true, error: null, runtimeType });

    const { info, serverInfo, nextCheckInSec } = await checkRuntime(runtimeType);
    if (generation !== checkGeneration) return null;
    set({ checking: false, available: info?.available ?? false, info, serverInfo, lastChecked: Date.now() });
    return nextCheckInSec ?? null;
  },

  downloadUpdate: async () => {
    const { available, runtimeType } = get();

    // For web runtime, there's no download - user uses in-app update or CLI
    if (runtimeType !== 'desktop' || !available) {
      return;
    }

    set({ downloading: true, error: null, progress: null });

    try {
      const desktopInfo = await checkForDesktopUpdates();
      if (!desktopInfo?.available) {
        throw new Error('Update detected, but desktop package is not ready yet. Retry in a moment.');
      }

      set((state) => ({
        info: state.info
          ? {
            ...state.info,
            ...desktopInfo,
            // Keep the richer sidecar-sourced changelog; desktopInfo.body is
            // often the bare "See release notes at..." fallback from the
            // updater and would otherwise clobber the nice changelog.
            body: state.info.body || desktopInfo.body,
            available: state.info.available,
          }
          : desktopInfo,
      }));

      if (!await downloadDesktopUpdate((progress) => set({ progress }))) {
        throw new Error('Desktop update only works on Local instance');
      }
      set({ downloading: false, downloaded: true });
    } catch (error) {
      set({
        downloading: false,
        error: errorMessage(error, 'Failed to download update'),
      });
    }
  },

  restartToUpdate: async () => {
    const { downloaded, runtimeType } = get();

    if (runtimeType !== 'desktop' || !downloaded) {
      return;
    }

    if (!await restartDesktopApp()) set({ error: 'Desktop restart only works on Local instance' });
  },

  reset: () => {
    checkGeneration += 1;
    set(initialState);
  },
}));

// Switching servers drops any check still in flight and the results that
// described the old server. The desktop app's own result and any update it is
// downloading belong to the app, so they stay.
subscribeRuntimeEndpointChanged((detail) => {
  if (detail.runtimeKey === detail.previousRuntimeKey) return;
  checkGeneration += 1;
  const { runtimeType, info } = useUpdateStore.getState();
  // A browser's only result is its server's; a local desktop offline result
  // also belongs to the previous server, not the app's own updater feed.
  const clearClientInfo = runtimeType === 'web' || info?.offline === true;
  useUpdateStore.setState({
    checking: false,
    serverInfo: null,
    lastChecked: null,
    error: null,
    ...(clearClientInfo ? { info: null, available: false } : {}),
  });
});
