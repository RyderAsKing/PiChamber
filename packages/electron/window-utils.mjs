// Small operations on open windows, shared by every module that has one.

import { app, BrowserWindow, screen } from 'electron';
import log from 'electron-log/main.js';

import { isMac, isWindows, liveMainWindow } from './desktop-context.mjs';
import { mutateSettings, readSettings } from './settings-store.mjs';

export const MIN_WINDOW_WIDTH = 800;
export const MIN_WINDOW_HEIGHT = 520;
const MIN_RESTORE_WINDOW_WIDTH = 900;
const MIN_RESTORE_WINDOW_HEIGHT = 560;

export const emitToWindow = (browserWindow, event, detail) => {
  if (!browserWindow || browserWindow.isDestroyed()) return;
  browserWindow.webContents.send('pichamber:emit', { event, detail });
};

export const emitToAllWindows = (event, detail) => {
  for (const browserWindow of BrowserWindow.getAllWindows()) emitToWindow(browserWindow, event, detail);
};

export const setTaskbarProgress = (value) => {
  if (!isWindows) return;
  for (const browserWindow of BrowserWindow.getAllWindows()) browserWindow.setProgressBar(value);
};

/** Bring a window to the front, restoring it when minimized or hidden. */
export const showWindow = (browserWindow) => {
  if (!browserWindow || browserWindow.isDestroyed()) return;
  // macOS: bring the app to foreground FIRST. When the window is minimized
  // to the Dock or hidden via Cmd+H, the app is in the background, and
  // subsequent show/restore/focus calls won't pull it forward.
  if (isMac) app.focus({ steal: true });
  if (browserWindow.isMinimized()) browserWindow.restore();
  browserWindow.show();
  browserWindow.focus();
  browserWindow.moveTop();
};

/** The focused window, else the main one, else any. */
export const menuTargetWindow = () => (
  BrowserWindow.getFocusedWindow() || liveMainWindow() || BrowserWindow.getAllWindows()[0] || null
);

const saveWindowState = () => {
  const browserWindow = liveMainWindow();
  if (!browserWindow) return;
  const bounds = browserWindow.getBounds();
  const windowState = {
    ...bounds,
    width: Math.max(bounds.width, MIN_WINDOW_WIDTH),
    height: Math.max(bounds.height, MIN_WINDOW_HEIGHT),
    maximized: browserWindow.isMaximized(),
    fullscreen: browserWindow.isFullScreen(),
  };
  mutateSettings((settings) => {
    settings.desktopWindowState = windowState;
  }).catch((error) => log.warn('[electron] failed to save the window position', error));
};

let saveTimer = null;

/** Remember the main window's geometry; other windows always open fresh. */
export const persistWindowState = (browserWindow, { immediate = false } = {}) => {
  if (!browserWindow || browserWindow !== liveMainWindow()) return;
  clearTimeout(saveTimer);
  if (immediate) saveWindowState();
  else saveTimer = setTimeout(saveWindowState, 300);
};

/** Saved main-window geometry, moved onto a screen that still exists. */
export const readSavedWindowState = () => {
  const saved = readSettings().desktopWindowState;
  if (typeof saved?.width !== 'number' || typeof saved.height !== 'number') return null;
  const width = Math.max(MIN_RESTORE_WINDOW_WIDTH, Math.round(saved.width));
  const height = Math.max(MIN_RESTORE_WINDOW_HEIGHT, Math.round(saved.height));
  const maximized = saved.maximized === true;
  if (!Number.isFinite(saved.x) || !Number.isFinite(saved.y)) return { bounds: { width, height }, maximized };

  const x = Math.round(saved.x);
  const y = Math.round(saved.y);
  const { workArea } = screen.getDisplayMatching({ x, y, width, height });
  const fit = (position, size, areaStart, areaSize, minimum) => {
    const clampedSize = Math.min(size, Math.max(minimum, areaSize));
    const lastPosition = Math.max(areaStart, areaStart + areaSize - clampedSize);
    return [Math.min(Math.max(position, areaStart), lastPosition), clampedSize];
  };
  const [fitX, fitWidth] = fit(x, width, workArea.x, workArea.width, MIN_WINDOW_WIDTH);
  const [fitY, fitHeight] = fit(y, height, workArea.y, workArea.height, MIN_WINDOW_HEIGHT);
  return { bounds: { x: fitX, y: fitY, width: fitWidth, height: fitHeight }, maximized };
};
