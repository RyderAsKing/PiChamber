// Desktop-only switches from Settings: keep awake, performance recording, tray
// window behavior and launch at login. Each answers `{ supported, enabled }`.

import { app, powerSaveBlocker, webContents } from 'electron';
import log from 'electron-log/main.js';
import path from 'node:path';

import { APP_USER_MODEL_ID, APP_VERSION, isLinux, isMac, isWindows, linuxPackageType } from './desktop-context.mjs';
import {
  isTrayWindowBehaviorSupported,
  readCloseToTrayEnabled,
  readMinimizeToTrayEnabled,
} from './desktop-window-behavior.mjs';
import { readLinuxAutostartEnabled, setLinuxAutostartEnabled } from './linux-autostart.mjs';
import { createProcessPerformanceRecorder } from './process-performance-recorder.mjs';
import { mutateSettings, readSettings } from './settings-store.mjs';

const BACKGROUND_START_ARG = '--background';

const saveSwitch = (key, enabled) => mutateSettings((settings) => {
  settings[key] = enabled;
});

let keepAwakeBlockerId = null;

const isKeptAwake = () => keepAwakeBlockerId !== null;

const setKeepAwakeActive = (active) => {
  if (active === isKeptAwake()) return;
  if (active) {
    keepAwakeBlockerId = powerSaveBlocker.start('prevent-app-suspension');
  } else {
    powerSaveBlocker.stop(keepAwakeBlockerId);
    keepAwakeBlockerId = null;
  }
};

const performanceRecorder = createProcessPerformanceRecorder({
  outputDirectory: path.join(app.getPath('userData'), 'performance'),
  appMetadata: { version: APP_VERSION, platform: process.platform, arch: process.arch, packaged: app.isPackaged },
  getProcessMetrics: () => app.getAppMetrics(),
  getMainMemoryUsage: () => process.memoryUsage(),
  getWebContentsCount: () => webContents.getAllWebContents().length,
  logger: log,
});

const keepAwake = {
  get: () => ({ supported: true, enabled: readSettings().desktopKeepAwakeEnabled === true, active: isKeptAwake() }),
  set: async (enabled) => {
    await saveSwitch('desktopKeepAwakeEnabled', enabled);
    setKeepAwakeActive(enabled);
    return keepAwake.get();
  },
};

const performanceRecording = {
  get: () => ({
    supported: true,
    enabled: readSettings().desktopProcessPerformanceRecordingEnabled === true,
    active: performanceRecorder.isActive(),
  }),
  set: async (enabled) => {
    if (!enabled) performanceRecorder.stop();
    const recording = enabled && (await performanceRecorder.start()).active;
    await saveSwitch('desktopProcessPerformanceRecordingEnabled', recording);
    return performanceRecording.get();
  },
};

const trayBehavior = (key, readEnabled) => {
  const supported = isTrayWindowBehaviorSupported(process.platform);
  const get = () => ({ supported, enabled: supported && readEnabled(readSettings()) });
  return {
    get,
    set: async (enabled) => {
      if (supported) await saveSwitch(key, enabled);
      return get();
    },
  };
};

// Windows matches the login item by path, arguments and name.
const loginItemOptions = () => isWindows
  ? { path: process.execPath, args: [BACKGROUND_START_ARG], name: APP_USER_MODEL_ID }
  : {};

const applyLaunchAtLogin = async (enabled) => {
  if (isLinux) {
    await setLinuxAutostartEnabled({
      enabled,
      appName: app.getName(),
      // Nix store paths change with every upgrade and are removed by garbage
      // collection, so a Nix install autostarts the `pichamber` command on PATH.
      executable: linuxPackageType() === 'nix' ? 'pichamber' : undefined,
      backgroundArg: BACKGROUND_START_ARG,
    });
    return;
  }
  app.setLoginItemSettings({
    openAtLogin: enabled,
    ...(isMac
      ? { openAsHidden: enabled, args: enabled ? [BACKGROUND_START_ARG] : [] }
      : { ...loginItemOptions(), enabled }),
  });
};

const launchAtLogin = {
  get: async () => ({
    supported: true,
    enabled: isLinux
      ? await readLinuxAutostartEnabled()
      : app.getLoginItemSettings(loginItemOptions()).openAtLogin,
  }),
  set: async (enabled) => {
    await applyLaunchAtLogin(enabled);
    return launchAtLogin.get();
  },
};

/** Switches by the name in `desktop_get_<name>` / `desktop_set_<name>`. */
export const desktopSwitches = {
  launch_at_login: launchAtLogin,
  minimize_to_tray: trayBehavior('desktopMinimizeToTrayEnabled', readMinimizeToTrayEnabled),
  close_to_tray: trayBehavior('desktopCloseToTrayEnabled', readCloseToTrayEnabled),
  keep_awake: keepAwake,
  process_performance_recording: performanceRecording,
};

export const isBackgroundStart = () => {
  if (process.argv.includes(BACKGROUND_START_ARG)) return true;
  if (isLinux) return false;
  const { wasOpenedAtLogin, wasOpenedAsHidden } = app.getLoginItemSettings(loginItemOptions());
  return wasOpenedAtLogin === true || wasOpenedAsHidden === true;
};

/** Re-register an enabled login entry, whose path or arguments an update may have changed. */
export const refreshLaunchAtLogin = async () => {
  if (!app.isPackaged) return;
  try {
    const { enabled } = await launchAtLogin.get();
    if (enabled) await applyLaunchAtLogin(true);
  } catch (error) {
    log.warn('[electron] failed to refresh launch at login', error);
  }
};

export const startBackgroundActivity = async () => {
  const settings = readSettings();
  setKeepAwakeActive(settings.desktopKeepAwakeEnabled === true);
  if (settings.desktopProcessPerformanceRecordingEnabled === true) await performanceRecorder.start();
};

export const stopBackgroundActivity = () => {
  setKeepAwakeActive(false);
  performanceRecorder.stop();
};
