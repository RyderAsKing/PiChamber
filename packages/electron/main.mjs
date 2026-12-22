// Desktop entry point: process-wide Electron setup and the startup order.
// desktop-context.mjs names the app, so it must stay the first import.

import {
  APP_VERSION,
  DEEP_LINK_PROTOCOL,
  UI_PROTOCOL,
  isDev,
  linuxPackageType,
  recordStartupPhase,
  state,
} from './desktop-context.mjs';
import { app, BrowserWindow, nativeTheme, powerMonitor, protocol } from 'electron';
import contextMenu from 'electron-context-menu';
import log from 'electron-log/main.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { setupApplicationMenu } from './app-menu.mjs';
import { isDeepLink } from './deep-link-url.mjs';
import { handleDeepLinks } from './deep-links.mjs';
import { focusForegroundWindow } from './desktop-notifications.mjs';
import { isBackgroundStart, refreshLaunchAtLogin, startBackgroundActivity } from './desktop-preferences.mjs';
import { setupAutoUpdater } from './desktop-updates.mjs';
import { registerIpc } from './ipc.mjs';
import { recoverLinuxAppImageUpdate } from './linux-appimage-update.mjs';
import { shouldSkipLocalServer } from './local-server.mjs';
import { inspectPackagedUi, registerPackagedUiProtocol } from './packaged-ui.mjs';
import { isSafeExternalUrl } from './path-open-utils.mjs';
import { readSettings } from './settings-store.mjs';
import { resolveThemeSource, windowBackgroundColor } from './splash.mjs';
import { resolveStartup } from './startup.mjs';
import { shouldIgnoreLoopbackConnectionLimit } from './startup-url-selection.mjs';
import { setupTray } from './tray.mjs';
import { emitToAllWindows } from './window-utils.mjs';
import {
  activateMainWindow,
  confirmAppImageUpdate,
  openSplashWindow,
  revealLastWindow,
  revealMainWindow,
} from './windows.mjs';

const LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// The Linux AppImage AppRun wrapper adds --no-sandbox before launching
// Electron. Installed .deb/.rpm packages use the native executable directly,
// so their package managers can retain Electron's normal sandbox setup.
app.commandLine.appendSwitch('proxy-bypass-list', '<-loopback>');
// Lift Chromium's per-host cap only for bundled UI. Applying this to Vite HMR
// lets the renderer request most of the module graph at once, overwhelming the
// dev server's transform pipeline and leaving the HTML splash visible for up
// to a minute before React mounts.
if (shouldIgnoreLoopbackConnectionLimit({
  development: isDev,
  packagedUi: process.env.PICHAMBER_ELECTRON_USE_BUNDLED_UI === '1',
})) {
  app.commandLine.appendSwitch('ignore-connections-limit', '127.0.0.1,localhost');
}

protocol.registerSchemesAsPrivileged([{
  scheme: UI_PROTOCOL,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    // Off by default for custom schemes: without it every launch compiles
    // the whole UI again.
    codeCache: true,
  },
}]);

if (!app.requestSingleInstanceLock()) {
  app.exit(0);
  process.exit(0);
}

try {
  process.chdir(os.homedir());
} catch {
}

const setupLogging = () => {
  log.initialize();
  log.transports.file.maxSize = 5 * 1024 * 1024;
  log.transports.file.level = 'info';
  log.transports.console.level = isDev ? 'debug' : 'warn';

  // The in-process web server runs in this same Node process and uses plain
  // `console.log/warn/error`. Without piping console through electron-log,
  // that output never lands in ~/Library/Logs/PiChamber/main.log and we
  // can't diagnose issues (for example, daemon lifecycle and SSE disconnects)
  // after the fact.
  Object.assign(console, log.functions);

  try {
    const directory = path.dirname(log.transports.file.getFile().path);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filePath = path.join(directory, entry.name);
      if (entry.isFile() && fs.statSync(filePath).mtimeMs < Date.now() - LOG_MAX_AGE_MS) fs.unlinkSync(filePath);
    }
  } catch (error) {
    log.warn('[electron] failed to remove old logs:', error);
  }
};

setupLogging();
if (!app.isDefaultProtocolClient(DEEP_LINK_PROTOCOL)) app.setAsDefaultProtocolClient(DEEP_LINK_PROTOCOL);
contextMenu({ showInspectElement: isDev, showSaveImageAs: true, showCopyImage: true, showCopyLink: true });
registerIpc();

// Popups of a page in the PiChamber browser open in that same webview.
app.on('web-contents-created', (_event, contents) => {
  if (contents.getType() !== 'webview') return;
  contents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      contents.loadURL(url).catch((error) => log.warn('[webview] failed to load popup URL in place:', error));
    }
    return { action: 'deny' };
  });
});

app.on('second-instance', (_event, argv) => {
  handleDeepLinks(argv.filter(isDeepLink));
  if (BrowserWindow.getAllWindows().length > 0) focusForegroundWindow();
  else void revealMainWindow();
});

app.on('open-url', (event, url) => {
  event.preventDefault();
  handleDeepLinks([url]);
  // Before `ready` macOS delivers the link that launched the app; startup opens the window.
  if (app.isReady() && BrowserWindow.getAllWindows().length === 0) void revealMainWindow();
});

app.on('activate', () => void revealLastWindow());

const recoverAppImageUpdate = async () => {
  if (linuxPackageType() !== 'AppImage') return;
  try {
    const recovery = await recoverLinuxAppImageUpdate({
      appImagePath: process.env.APPIMAGE,
      appDataDirectory: app.getPath('userData'),
    });
    if (recovery.pending || recovery.recovered) {
      log.info('[electron] Linux AppImage update recovery state', recovery);
    }
  } catch (error) {
    log.warn('[electron] failed to inspect Linux AppImage update recovery state', error);
  }
};

const setupTheme = () => {
  const settings = readSettings();
  nativeTheme.themeSource = resolveThemeSource(settings);
  nativeTheme.on('updated', () => {
    const color = windowBackgroundColor();
    for (const browserWindow of BrowserWindow.getAllWindows()) browserWindow.setBackgroundColor(color);
  });
};

const startInBackground = async () => {
  const { runtime, bootOutcome } = await resolveStartup();
  await confirmAppImageUpdate();
  // A window opened meanwhile has already resolved and set these.
  if (state.startupResolved) return;
  state.runtime = runtime;
  state.bootOutcome = bootOutcome;
  // Serverless background startup re-probes the remote when a window is
  // eventually opened instead of trusting reachability from login time.
  state.startupResolved = !shouldSkipLocalServer();
  log.info('[electron] started in background without window');
};

const start = async () => {
  recordStartupPhase('electron.app.ready');
  const background = isBackgroundStart();
  log.info('[electron] app starting', {
    version: APP_VERSION,
    packaged: app.isPackaged,
    platform: process.platform,
    arch: process.arch,
    background,
    linuxPackageType: linuxPackageType(),
    packagedUi: app.isPackaged ? inspectPackagedUi() : null,
  });

  await recoverAppImageUpdate();
  await startBackgroundActivity();
  setupTheme();
  registerPackagedUiProtocol();
  setupAutoUpdater();
  setupApplicationMenu();
  setupTray();
  await refreshLaunchAtLogin();
  // Lets the renderer reconnect its event stream right after the OS wakes up
  // instead of waiting for the heartbeat watchdog.
  powerMonitor.on('resume', () => emitToAllWindows('pichamber:system-resume', { timestamp: Date.now() }));

  handleDeepLinks(process.argv.filter(isDeepLink));
  if (background) {
    await startInBackground();
    return;
  }
  openSplashWindow();
  await activateMainWindow(await resolveStartup());
};

app.whenReady().then(start).catch((error) => {
  log.error('[electron] startup failed:', error);
  app.exit(1);
});
