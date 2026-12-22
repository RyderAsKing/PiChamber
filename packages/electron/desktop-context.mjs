// Process-wide identity and state of the desktop main process. Importing this
// module names the app and pins its version, so every module that touches
// userData, logs or electron-updater must import it first.

import { app } from 'electron';
import log from 'electron-log/main.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveElectronUpdaterVersion } from './app-version.mjs';
import { resolveLinuxPackageType } from './updater-capability.mjs';

const startedAt = performance.now();
const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));

export const isMac = process.platform === 'darwin';
export const isWindows = process.platform === 'win32';
export const isLinux = process.platform === 'linux';
export const isDev = process.env.PICHAMBER_ELECTRON_DEV === '1' || !app.isPackaged;

export const DEEP_LINK_PROTOCOL = 'pichamber';
export const UI_PROTOCOL = 'pichamber-ui';
export const PACKAGED_UI_ORIGIN = `${UI_PROTOCOL}://app`;
export const APP_USER_MODEL_ID = app.isPackaged ? 'dev.pichamber.desktop' : 'dev.pichamber.desktop.dev';

// Set the product name early so electron-log derives its log directory as
// ~/Library/Logs/PiChamber/ (not ~/Library/Logs/@pichamber/electron/).
app.setName('PiChamber');
if (isLinux) app.setDesktopName('pichamber.desktop');
if (isDev) app.setPath('userData', path.join(app.getPath('appData'), 'PiChamber Dev'));
app.setAppUserModelId(APP_USER_MODEL_ID);

const readPackageVersion = () => {
  for (const directory of [moduleDirectory, path.join(moduleDirectory, '..'), app.getAppPath()]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
      if (parsed?.name === '@pichamber/electron' && typeof parsed.version === 'string') return parsed.version;
    } catch {
    }
  }
  return app.getVersion();
};

export const APP_VERSION = resolveElectronUpdaterVersion(readPackageVersion());
app.setVersion(APP_VERSION);

export const state = {
  serverHandle: null,
  // Origin of the local PiChamber server, null without one.
  localUrl: null,
  // Page a window on the local UI loads. Set once startup has resolved.
  localUiUrl: null,
  // Runtime the main window talks to.
  runtime: { apiBaseUrl: '', clientToken: '', requestHeaders: {} },
  bootOutcome: null,
  startupResolved: false,
  mainWindow: null,
  lastFocusedWindowId: null,
  miniChatWindowsBySession: new Map(),
  unreachableHosts: new Set(),
  // `{ destroy }` while the tray icon is shown.
  tray: null,
  quitRequested: false,
  quitConfirmed: false,
  quitInProgress: false,
  quitConfirmationPending: false,
  backgroundShutdownComplete: false,
  installingUpdate: false,
  linuxUpdateInProgress: false,
  pendingUpdate: null,
};

export const liveMainWindow = () => (
  state.mainWindow && !state.mainWindow.isDestroyed() ? state.mainWindow : null
);

export const resourceRoot = () => isDev ? path.join(moduleDirectory, 'resources') : process.resourcesPath;
export const preloadPath = () => path.join(isDev ? moduleDirectory : app.getAppPath(), 'preload.mjs');

export const windowIconPath = () => {
  if (isMac) return undefined;
  const iconPath = path.join(resourceRoot(), 'icons', isLinux ? 'icon.png' : 'icon.ico');
  return fs.existsSync(iconPath) ? iconPath : undefined;
};

export const linuxPackageType = () => resolveLinuxPackageType({
  packaged: app.isPackaged,
  resourcesPath: resourceRoot(),
});

export const shouldUsePackagedUi = () => {
  if (process.env.PICHAMBER_ELECTRON_LOAD_SERVER_UI === '1') return false;
  return process.env.PICHAMBER_ELECTRON_USE_BUNDLED_UI === '1' || app.isPackaged;
};
export const packagedUiUrl = (page = 'index.html') => `${PACKAGED_UI_ORIGIN}/${page}`;
export const hmrUiUrl = () => `http://127.0.0.1:${process.env.PICHAMBER_HMR_UI_PORT || '5173'}`;

/** Log a startup phase for `PICHAMBER_STARTUP_PERF`. Never include the URL. */
export const recordStartupPhase = (phase, details = {}) => {
  if (!['1', 'true'].includes(String(process.env.PICHAMBER_STARTUP_PERF ?? '').toLowerCase())) return;
  log.info('[startup-performance]', {
    phase,
    at: Date.now(),
    totalDurationMs: performance.now() - startedAt,
    ...details,
  });
};
