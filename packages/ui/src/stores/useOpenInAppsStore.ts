import { create } from 'zustand';

import { fetchDesktopInstalledApps, isDesktopLocalOriginActive, type DesktopSettings, type InstalledDesktopAppInfo } from '@/lib/desktop';
import { OPEN_IN_APPS, DEFAULT_OPEN_IN_APP_ID, OPEN_IN_ALWAYS_AVAILABLE_APP_IDS, getOpenInAppById, getPlatformOpenInApp, type OpenInApp } from '@/lib/openInApps';
import { updateDesktopSettings } from '@/lib/persistence';
import { getSafeStorage } from '@/stores/utils/safeStorage';

export type OpenInAppOption = OpenInApp & {
  iconDataUrl?: string;
};

type OpenInAppsState = {
  selectedAppId: string;
  availableApps: OpenInAppOption[];
  hasLoadedApps: boolean;
  isCacheStale: boolean;
  isScanning: boolean;
  initialize: () => void;
  loadInstalledApps: (force?: boolean) => Promise<void>;
  selectApp: (appId: string) => Promise<void>;
};

const STORAGE_KEY = 'openInAppId';
/** How long to wait before asking again: after a failure, and after a first scan that found nothing yet. */
const FAILED_RETRY_DELAYS_MS = [1000, 3000, 7000];
const EMPTY_RETRY_DELAYS_MS = [800, 1600, 3200];

const listAvailableApps = (installed: InstalledDesktopAppInfo[]): OpenInAppOption[] => {
  const icons = new Map(installed.map((app) => [app.name, app.iconDataUrl ?? undefined]));
  return OPEN_IN_APPS
    .filter((app) => icons.has(app.appName) || OPEN_IN_ALWAYS_AVAILABLE_APP_IDS.has(app.id))
    .map((app) => ({ ...getPlatformOpenInApp(app), iconDataUrl: icons.get(app.appName) }));
};

let initialized = false;
let loading = false;
let retryAttempt = 0;
let retryTimeout: ReturnType<typeof setTimeout> | undefined;

export const useOpenInAppsStore = create<OpenInAppsState>()((set, get) => ({
  selectedAppId: getOpenInAppById(getSafeStorage().getItem(STORAGE_KEY))?.id ?? DEFAULT_OPEN_IN_APP_ID,
  availableApps: listAvailableApps([]),
  hasLoadedApps: false,
  isCacheStale: false,
  isScanning: false,

  initialize: () => {
    if (initialized) return;
    initialized = true;

    void get().loadInstalledApps();

    window.addEventListener('pichamber:settings-synced', (event) => {
      const app = getOpenInAppById((event as CustomEvent<DesktopSettings>).detail.openInAppId);
      if (app) set({ selectedAppId: app.id });
    });
    // The app finished the scan it started in the background.
    window.addEventListener('pichamber:installed-apps-updated', (event) => {
      const { detail } = event as CustomEvent<InstalledDesktopAppInfo[]>;
      if (!Array.isArray(detail)) return;
      clearTimeout(retryTimeout);
      retryAttempt = 0;
      set({ availableApps: listAvailableApps(detail), hasLoadedApps: true, isCacheStale: false, isScanning: false });
    });
    // The local server may become the active one only after the first load.
    window.setTimeout(() => void get().loadInstalledApps(), 5000);
  },

  loadInstalledApps: async (force) => {
    if (!isDesktopLocalOriginActive() || loading || (get().hasLoadedApps && !force)) return;

    clearTimeout(retryTimeout);
    loading = true;
    set({ isScanning: true, hasLoadedApps: false });
    const { apps, success, hasCache, isCacheStale } = await fetchDesktopInstalledApps(
      OPEN_IN_APPS.map((app) => app.appName),
      force,
    );
    loading = false;

    const isFirstScanRunning = success && !hasCache && apps.length === 0;
    const retryDelays = success ? (isFirstScanRunning ? EMPTY_RETRY_DELAYS_MS : []) : FAILED_RETRY_DELAYS_MS;
    const retryDelay = retryDelays[retryAttempt];
    const willRetry = retryDelay !== undefined;
    if (willRetry) {
      retryAttempt += 1;
      retryTimeout = setTimeout(() => void get().loadInstalledApps(), retryDelay);
    } else if (success) {
      retryAttempt = 0;
    }
    set({
      availableApps: listAvailableApps(apps),
      hasLoadedApps: success && !willRetry,
      isCacheStale: hasCache && isCacheStale,
      isScanning: willRetry,
    });
  },

  selectApp: async (appId) => {
    if (!getOpenInAppById(appId)) return;
    set({ selectedAppId: appId });
    getSafeStorage().setItem(STORAGE_KEY, appId);
    await updateDesktopSettings({ openInAppId: appId });
  },
}));
