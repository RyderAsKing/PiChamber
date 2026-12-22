// Every PiChamber window: the main window, additional windows on another host,
// and Mini Chat. Owns what each page may load and which runtime it talks to.

import { app, BrowserWindow, shell } from 'electron';
import log from 'electron-log/main.js';
import os from 'node:os';

import {
  UI_PROTOCOL,
  isMac,
  linuxPackageType,
  liveMainWindow,
  packagedUiUrl,
  preloadPath,
  recordStartupPhase,
  shouldUsePackagedUi,
  state,
  windowIconPath,
} from './desktop-context.mjs';
import { localRuntime, readHostsConfig, shouldUseDevProxy, storedClientToken } from './desktop-hosts.mjs';
import { setWindowTarget } from './desktop-notifications.mjs';
import {
  isTrayWindowBehaviorSupported,
  readCloseToTrayEnabled,
  readMinimizeToTrayEnabled,
} from './desktop-window-behavior.mjs';
import { defaultRemoteHost, hostRuntime, hostWindowRuntime, normalizeHostUrl, sameOrigin, text } from './host-records.mjs';
import { confirmLinuxAppImageUpdate } from './linux-appimage-update.mjs';
import { inspectPackagedUi } from './packaged-ui.mjs';
import { openExternalUrlIfSafe } from './path-open-utils.mjs';
import { requestQuitWithConfirmation } from './quit.mjs';
import { sanitizeRuntimeRequestHeaders } from './runtime-request-headers.mjs';
import { readSettings } from './settings-store.mjs';
import { splashUrl, windowBackgroundColor } from './splash.mjs';
import { createReadyQueue } from './ready-queue.mjs';
import { resolveStartup, uiUrlFor } from './startup.mjs';
import {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  emitToWindow,
  persistWindowState,
  readSavedWindowState,
  showWindow,
} from './window-utils.mjs';

const TRAFFIC_LIGHT_POSITION = { x: 16, y: 17 };
const ERR_ABORTED = -3;

export const isTrayEnabled = () => !isMac || readSettings().desktopMacMenuBarEnabled !== false;

const macosMajorVersion = () => {
  if (!isMac) return 0;
  const [major, minor = 0] = process.getSystemVersion().split('.').map(Number);
  return major === 10 ? minor : major;
};

// --- Runtime of a window ------------------------------------------------------

// Runs in the page, so it must not use anything from this module. Remote pages
// learn where Local is, never this machine's home directory or credentials.
const applyRuntimeInPage = ({ localUrl, runtime, home, macosMajor, packagedOrigin, bootOutcome }) => {
  const { origin } = window.location;
  window.__PICHAMBER_MACOS_MAJOR__ = macosMajor;
  window.__PICHAMBER_LOCAL_ORIGIN__ = localUrl;
  window.__PICHAMBER_API_BASE_URL__ = runtime.apiBaseUrl;
  if (origin === packagedOrigin || (localUrl && origin === new URL(localUrl).origin)) {
    window.__PICHAMBER_HOME__ = home;
    window.__PICHAMBER_RUNTIME_HEADERS__ = runtime.requestHeaders;
    if (runtime.clientToken) window.__PICHAMBER_CLIENT_TOKEN__ = runtime.clientToken;
  }
  if (bootOutcome) window.__PICHAMBER_DESKTOP_BOOT_OUTCOME__ = bootOutcome;
};

const rendererRuntime = (url, runtime) => ({
  relayHostId: runtime.relayHostId || '',
  ...(shouldUseDevProxy(url, runtime.apiBaseUrl)
    ? { apiBaseUrl: '', clientToken: '', requestHeaders: {} }
    : {
        apiBaseUrl: runtime.apiBaseUrl,
        clientToken: runtime.clientToken,
        requestHeaders: sanitizeRuntimeRequestHeaders(runtime.requestHeaders),
      }),
});

/** Set the runtime a window's pages get, from its next page load on. */
const bindRuntime = (browserWindow, url, runtime) => {
  const pageRuntime = rendererRuntime(url, runtime);
  browserWindow.__ocRuntimeConfig = pageRuntime;
  browserWindow.__ocInitScript = `(${applyRuntimeInPage})(${JSON.stringify({
    localUrl: state.localUrl || '',
    runtime: pageRuntime,
    home: os.homedir(),
    macosMajor: macosMajorVersion(),
    packagedOrigin: `${UI_PROTOCOL}://app`,
    bootOutcome: state.bootOutcome,
  })})`;
};

/** Point the main window at `state.runtime` after the hosts configuration changed. */
export const syncMainWindowRuntime = () => {
  const mainWindow = liveMainWindow();
  if (mainWindow) bindRuntime(mainWindow, mainWindow.webContents.getURL(), state.runtime);
};

// --- Navigation ---------------------------------------------------------------

const documentClass = (url) => url.startsWith('data:') ? 'splash' : 'application';

const navigateWindow = async (browserWindow, url) => {
  const isMain = browserWindow === state.mainWindow;
  const startedAt = performance.now();
  if (isMain) recordStartupPhase('electron.navigation.start', { documentClass: documentClass(url) });
  try {
    await browserWindow.loadURL(url);
  } catch (error) {
    // Another navigation replaced this one.
    if (error.errno === ERR_ABORTED) return;
    throw error;
  }
  // The startup splash, and the app of a runtime switched away from, must not
  // be reachable with Back (the mouse back button or Back in the menu): the
  // splash is a dead end that shows its logo forever.
  if (documentClass(url) === 'application' && !browserWindow.isDestroyed()) {
    browserWindow.webContents.navigationHistory.clear();
  }
  if (isMain) {
    recordStartupPhase('electron.navigation.ready', {
      documentClass: documentClass(url),
      durationMs: performance.now() - startedAt,
    });
  }
};

/** Load a new window in the background; its page failure is already logged. */
const startNavigation = (browserWindow, url) => void navigateWindow(browserWindow, url).catch(() => {});

const openExternally = (url) => void openExternalUrlIfSafe(shell, url).catch(() => {});

// Any navigation target that isn't our own UI (local server / configured
// desktop hosts) should open in the user's default browser, not spawn another
// Electron window loading arbitrary web content.
const isAppNavigation = (browserWindow, target) => {
  if (!URL.canParse(target)) return false;
  if (['devtools:', `${UI_PROTOCOL}:`].includes(new URL(target).protocol)) return true;
  // In development the renderer is served by Vite, apart from the local API
  // server. Permit same-origin reloads so its full reloads stay in Electron.
  return [browserWindow.webContents.getURL(), state.localUrl, ...readHostsConfig().hosts.map((host) => host.url)]
    .some((allowed) => sameOrigin(allowed, target));
};

/** Mini Chat stays on the local UI and never opens a window of its own. */
const isMiniChatNavigation = (_browserWindow, target) => shouldUsePackagedUi()
  ? target.startsWith(packagedUiUrl(''))
  : sameOrigin(target, state.localUiUrl);

const guardNavigation = (browserWindow, isAllowed, { allowPopups }) => {
  browserWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (allowPopups && isAllowed(browserWindow, url)) return { action: 'allow' };
    openExternally(url);
    return { action: 'deny' };
  });
  browserWindow.webContents.on('will-navigate', (event, url) => {
    if (isAllowed(browserWindow, url)) return;
    event.preventDefault();
    openExternally(url);
  });
};

// --- Creating windows ---------------------------------------------------------

/**
 * Traffic lights disappear during dock-restore animation when using
 * titleBarStyle:'hidden' + custom trafficLightPosition. macOS caches a snapshot
 * of the window at miniaturize time and plays it during the genie-restore
 * animation. Re-assert the button position on 'minimize' (before the snapshot)
 * and on 'restore'/'show'/'focus' to cover other transient reset states.
 */
const keepTrafficLights = (browserWindow) => {
  const refresh = () => {
    if (browserWindow.isDestroyed()) return;
    browserWindow.setWindowButtonVisibility(true);
    browserWindow.setWindowButtonPosition(TRAFFIC_LIGHT_POSITION);
  };
  for (const event of ['minimize', 'restore', 'show', 'focus']) browserWindow.on(event, refresh);
  browserWindow.on('restore', () => setTimeout(refresh, 250));
};

/**
 * Shared window shell. `runtime` is fixed in the preload arguments, which a
 * page cannot replace; the main window passes none because it can switch hosts.
 */
const createWindow = ({ url, runtime, ...options }) => {
  const fixedRuntime = runtime ? rendererRuntime(url, runtime) : null;
  const browserWindow = new BrowserWindow({
    title: 'PiChamber',
    icon: windowIconPath(),
    show: false,
    backgroundColor: windowBackgroundColor(),
    ...(isMac ? { trafficLightPosition: TRAFFIC_LIGHT_POSITION } : { frame: false, autoHideMenuBar: true }),
    // Electron's hiddenInset adds its own extra inset, which leaves the controls
    // visibly lower than the app header. Use a plain hidden title bar instead.
    titleBarStyle: 'hidden',
    ...options,
    webPreferences: {
      additionalArguments: [
        `--pichamber-local-origin=${state.localUrl || ''}`,
        `--pichamber-home=${os.homedir()}`,
        `--pichamber-macos-major=${macosMajorVersion()}`,
        `--pichamber-tray-enabled=${isTrayEnabled() ? '1' : '0'}`,
        ...(fixedRuntime ? [
          `--pichamber-api-base-url=${fixedRuntime.apiBaseUrl}`,
          `--pichamber-client-token=${fixedRuntime.clientToken}`,
          `--pichamber-runtime-headers=${JSON.stringify(fixedRuntime.requestHeaders)}`,
          `--pichamber-relay-host-id=${fixedRuntime.relayHostId}`,
        ] : []),
      ],
      preload: preloadPath(),
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      // sandbox must stay off: the preload uses contextBridge + ipcRenderer
      // from Electron's Node layer. contextIsolation + nodeIntegration:false
      // keep the renderer world walled off from Node. Do NOT flip to true —
      // the preload would fail to load and the desktop bridge would be unavailable.
      sandbox: false,
      // Cache compiled UI code from the first launch instead of the third.
      v8CacheOptions: 'bypassHeatCheck',
    },
  });
  bindRuntime(browserWindow, url, runtime || state.runtime);

  const { webContents } = browserWindow;
  browserWindow.on('focus', () => {
    state.lastFocusedWindowId = browserWindow.id;
  });
  browserWindow.once('ready-to-show', () => {
    browserWindow.show();
    browserWindow.focus();
  });
  if (isMac) keepTrafficLights(browserWindow);
  webContents.on('dom-ready', () => {
    void webContents.executeJavaScript(browserWindow.__ocInitScript).catch(() => {});
  });

  const logPageFailure = (message, details) => log.error(message, {
    ...details,
    packagedUi: shouldUsePackagedUi() ? inspectPackagedUi() : null,
  });
  webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === ERR_ABORTED) return;
    logPageFailure('[electron] renderer failed to load', { errorCode, errorDescription, validatedURL });
  });
  webContents.on('render-process-gone', (_event, { reason, exitCode }) => {
    logPageFailure('[electron] renderer process exited', { reason, exitCode });
  });
  return browserWindow;
};

// Only the main window can go to the tray: nothing brings another one back.
const shouldHideToTray = (browserWindow, isEnabled) => (
  isTrayWindowBehaviorSupported(process.platform)
  && Boolean(state.tray)
  && browserWindow === state.mainWindow
  && isEnabled(readSettings())
);

const hideWindow = (browserWindow) => {
  persistWindowState(browserWindow, { immediate: true });
  browserWindow.hide();
};

export const minimizeWindow = (browserWindow) => {
  if (shouldHideToTray(browserWindow, readMinimizeToTrayEnabled)) hideWindow(browserWindow);
  else browserWindow.minimize();
};

const handleClose = (event, browserWindow) => {
  persistWindowState(browserWindow, { immediate: true });
  if (state.quitRequested) return;
  if (shouldHideToTray(browserWindow, readCloseToTrayEnabled)) {
    event.preventDefault();
    browserWindow.hide();
  } else if (browserWindow === state.mainWindow && isTrayWindowBehaviorSupported(process.platform)) {
    event.preventDefault();
    void requestQuitWithConfirmation();
  } else if (isMac && BrowserWindow.getAllWindows().filter((window) => window.isVisible()).length <= 1) {
    event.preventDefault();
    browserWindow.hide();
  }
};

/** A full app window; `restoreGeometry` puts it where the main window last was. */
const createAppWindow = ({ url, runtime, restoreGeometry = false }) => {
  const saved = restoreGeometry ? readSavedWindowState() : null;
  const browserWindow = createWindow({
    url,
    runtime,
    width: 1280,
    height: 800,
    ...saved?.bounds,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
  });
  if (saved?.maximized) browserWindow.maximize();

  browserWindow.on('minimize', (event) => {
    if (!shouldHideToTray(browserWindow, readMinimizeToTrayEnabled)) return;
    event.preventDefault();
    hideWindow(browserWindow);
  });
  browserWindow.on('resize', () => {
    if (isMac) emitToWindow(browserWindow, 'pichamber:window-resized');
    persistWindowState(browserWindow);
  });
  browserWindow.on('move', () => persistWindowState(browserWindow));
  for (const event of ['maximize', 'unmaximize']) {
    browserWindow.on(event, () => {
      emitToWindow(browserWindow, 'pichamber:window-maximized-changed', { maximized: event === 'maximize' });
      persistWindowState(browserWindow);
    });
  }
  browserWindow.on('close', (event) => handleClose(event, browserWindow));

  const { webContents } = browserWindow;
  webContents.setZoomFactor(1);
  webContents.on('zoom-changed', () => webContents.setZoomFactor(1));
  webContents.on('did-finish-load', () => webContents.setZoomFactor(1));
  guardNavigation(browserWindow, isAppNavigation, { allowPopups: true });
  return browserWindow;
};

// --- Main window --------------------------------------------------------------

const mainWindowQueue = createReadyQueue(() => (
  state.startupResolved && liveMainWindow()?.webContents.isLoading() === false
));

/** Run a task once the main window shows the app, now when it already does. */
export const whenMainWindowReady = mainWindowQueue.run;

/** An AppImage update has worked once the packaged UI of the new version runs. */
export const confirmAppImageUpdate = async () => {
  if (linuxPackageType() !== 'AppImage' || !inspectPackagedUi().ok) return;
  await confirmLinuxAppImageUpdate({
    appImagePath: process.env.APPIMAGE,
    appDataDirectory: app.getPath('userData'),
  }).catch((error) => log.warn('[electron] failed to confirm Linux AppImage update', error));
};

const createMainWindow = (url) => {
  const mainWindow = createAppWindow({ url, restoreGeometry: true });
  state.mainWindow = mainWindow;
  mainWindow.on('closed', () => {
    if (state.mainWindow === mainWindow) state.mainWindow = null;
  });

  const { webContents } = mainWindow;
  const recordPage = (phase) => recordStartupPhase(phase, { documentClass: documentClass(webContents.getURL()) });
  mainWindow.once('ready-to-show', () => recordPage('electron.window.ready-to-show'));
  webContents.on('dom-ready', () => recordPage('electron.renderer.dom-ready'));
  webContents.on('did-finish-load', () => {
    recordPage('electron.renderer.loaded');
    if (webContents.getURL().startsWith(`${UI_PROTOCOL}:`)) void confirmAppImageUpdate();
    // The page has loaded but its listeners mount a moment later.
    setTimeout(mainWindowQueue.flush, 400).unref();
  });
  startNavigation(mainWindow, url);
};

/** Show the main window on its splash while startup resolves, unless it is already open. */
export const openSplashWindow = () => {
  if (!liveMainWindow()) createMainWindow(splashUrl());
};

/** Point the app at a runtime and show it in the main window. */
export const activateMainWindow = async ({ url, runtime, bootOutcome }) => {
  state.startupResolved = true;
  state.runtime = { ...runtime, requestHeaders: sanitizeRuntimeRequestHeaders(runtime.requestHeaders) };
  state.bootOutcome = bootOutcome;

  const mainWindow = liveMainWindow();
  if (!mainWindow) {
    createMainWindow(url);
    return;
  }
  bindRuntime(mainWindow, url, state.runtime);
  await navigateWindow(mainWindow, url);
  if (mainWindow.isDestroyed()) return;
  mainWindow.show();
  mainWindow.focus();
};

const reopenMainWindow = async () => activateMainWindow(
  state.startupResolved
    ? { url: uiUrlFor(state.runtime), runtime: state.runtime, bootOutcome: state.bootOutcome }
    : await resolveStartup(),
);

let reopening = null;

/**
 * Bring the main window forward, creating it when it is gone. A live window is
 * never navigated: that would reload the app.
 */
export const revealMainWindow = async () => {
  if (!liveMainWindow()) {
    reopening ??= reopenMainWindow()
      .catch((error) => log.error('[electron] failed to open the main window', error))
      .finally(() => {
        reopening = null;
      });
    await reopening;
  }
  showWindow(state.mainWindow);
};

export const hideMainWindow = () => {
  const mainWindow = liveMainWindow();
  if (mainWindow?.isVisible()) hideWindow(mainWindow);
};

export const toggleMainWindow = async () => {
  const mainWindow = liveMainWindow();
  if (mainWindow?.isVisible() && !mainWindow.isMinimized()) hideWindow(mainWindow);
  else await revealMainWindow();
};

/** Open a session, or a new-session draft without one, in the main window. */
export const openInMainWindow = async ({ sessionId = '', directory = '' }) => {
  whenMainWindowReady(() => {
    if (sessionId) emitToWindow(state.mainWindow, 'pichamber:open-session', { sessionId, directory });
    else emitToWindow(state.mainWindow, 'pichamber:menu-action', 'new-session');
  });
  await revealMainWindow();
};

/** The window the user was last on: focused, last focused, visible, then any. */
export const revealLastWindow = async () => {
  const windows = BrowserWindow.getAllWindows();
  if (windows.length === 0) {
    await revealMainWindow();
    return;
  }
  showWindow(
    BrowserWindow.getFocusedWindow()
    || windows.find((window) => window.id === state.lastFocusedWindowId)
    || windows.find((window) => window.isVisible() && !window.isMinimized())
    || windows[0],
  );
};

// --- Additional windows -------------------------------------------------------

export const openAppWindow = (runtime) => {
  const url = uiUrlFor(runtime);
  if (!state.startupResolved || !url) return;
  startNavigation(createAppWindow({ url, runtime }), url);
};

/** New Window: on the default host, or the local server when that was unreachable. */
export const openDefaultWindow = () => {
  const host = defaultRemoteHost(readHostsConfig());
  const usable = host && (host.relay || !state.unreachableHosts.has(hostRuntime(host).apiBaseUrl));
  openAppWindow(usable ? hostWindowRuntime(host) : localRuntime());
};

// --- Mini Chat ----------------------------------------------------------------

/** Runtime for a Mini Chat opened from a window: what the page asked for, else the window's own. */
const miniChatRuntime = (browserWindow, args) => {
  const windowRuntime = browserWindow?.__ocRuntimeConfig;
  const apiBaseUrl = normalizeHostUrl(text(args.apiBaseUrl) || windowRuntime?.apiBaseUrl || state.runtime.apiBaseUrl) || '';
  // Credentials never move to another server.
  const inherited = sameOrigin(windowRuntime?.apiBaseUrl, apiBaseUrl) ? windowRuntime : null;
  return {
    apiBaseUrl,
    clientToken: text(args.clientToken) || inherited?.clientToken || storedClientToken(apiBaseUrl, readHostsConfig()),
    requestHeaders: args.requestHeaders || inherited?.requestHeaders || {},
  };
};

const miniChatUrl = (params) => {
  const url = new URL(shouldUsePackagedUi() ? packagedUiUrl('mini-chat.html') : '/mini-chat.html', state.localUiUrl);
  for (const [name, value] of Object.entries(params)) {
    if (value) url.searchParams.set(name, value);
  }
  return url.toString();
};

/** Open a Mini Chat on a session, or on a draft without one. One window per session and server. */
export const openMiniChatWindow = async (openerWindow, args) => {
  if (!state.localUiUrl) throw new Error('Local UI is not available');
  const sessionId = text(args.sessionId);
  const directory = text(args.directory);
  const runtime = miniChatRuntime(openerWindow, args);
  const sessionKey = sessionId && `${runtime.apiBaseUrl || 'local'}\n${sessionId}`;
  const existing = state.miniChatWindowsBySession.get(sessionKey);
  if (existing) {
    showWindow(existing);
    return;
  }

  const url = miniChatUrl({ mode: sessionId ? 'session' : 'draft', sessionId, directory, projectId: text(args.projectId) });
  const browserWindow = createWindow({
    url,
    runtime,
    title: 'PiChamber Mini Chat',
    width: 520,
    height: 760,
    minWidth: 360,
    minHeight: 480,
  });
  browserWindow.__ocMiniChat = true;
  setWindowTarget(browserWindow.webContents, {
    sessionId,
    directory,
    hostKey: runtime.apiBaseUrl || state.localUrl,
    isMiniChat: true,
    isLocal: true,
  });
  if (sessionKey) {
    state.miniChatWindowsBySession.set(sessionKey, browserWindow);
    browserWindow.on('closed', () => state.miniChatWindowsBySession.delete(sessionKey));
  }
  guardNavigation(browserWindow, isMiniChatNavigation, { allowPopups: false });
  await navigateWindow(browserWindow, url);
};

export const setMiniChatPinned = (browserWindow, pinned) => {
  if (!browserWindow?.__ocMiniChat) throw new Error('Pinning is only available for Mini Chat windows');
  browserWindow.setAlwaysOnTop(pinned, 'floating');
  if (isMac && !pinned) browserWindow.setVisibleOnAllWorkspaces(false);
  return { pinned };
};
