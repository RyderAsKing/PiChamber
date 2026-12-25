// The tray (menu bar) icon and its menu.

import { app, Menu, nativeImage, nativeTheme, Tray } from 'electron';
import log from 'electron-log/main.js';
import path from 'node:path';

import { isLinux, isMac, isWindows, resourceRoot, state } from './desktop-context.mjs';
import { queryWindowsRegistryValue } from './shell-env.mjs';
import { emitToWindow, menuTargetWindow } from './window-utils.mjs';
import { hideMainWindow, isTrayEnabled, openInMainWindow, revealMainWindow, toggleMainWindow, whenMainWindowReady } from './windows.mjs';

// Linux StatusNotifier hosts often blank or drop oversized tray images; keep
// the icon at a panel-typical size so AppImage trays stay visible.
const LINUX_ICON_SIZE = { width: 22, height: 22, quality: 'best' };

// Windows ignores template images, so the notification area gets a glyph
// matched to the taskbar: white on a dark taskbar, dark on a light one. The
// taskbar follows the Windows mode, which can differ from the app mode and
// from PiChamber's own theme (nativeTheme.themeSource), so never use
// shouldUseDarkColors here.
//
// nativeTheme.shouldUseDarkColorsForSystemIntegratedUI reads the taskbar mode
// only once Electron handles a native theme update; before that it reports the
// app mode. Read the registry for the first icon, then trust nativeTheme in
// the `updated` listener, where Electron has just re-read the same value.
const isWindowsTaskbarDarkAtStartup = () => {
  const usesLight = Number.parseInt(queryWindowsRegistryValue(
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize',
    'SystemUsesLightTheme',
  ), 16);
  return Number.isNaN(usesLight) ? nativeTheme.shouldUseDarkColorsForSystemIntegratedUI : usesLight === 0;
};

const trayIcon = ({ windowsTaskbarDark = false } = {}) => {
  const load = (...segments) => nativeImage.createFromPath(path.join(resourceRoot(), 'icons', ...segments));
  if (isWindows) return load('tray', windowsTaskbarDark ? 'tray-win-on-dark.ico' : 'tray-win-on-light.ico');
  if (isLinux) return load('icon.png').resize(LINUX_ICON_SIZE);
  // macOS picks the @2x file next to it and tints the alpha.
  const image = load('tray', 'trayTemplate-idle.png');
  image.setTemplateImage(true);
  return image;
};

// Mini Chat opens its own small window; it only needs a page with context, not
// the main window in front.
const openMiniChat = async () => {
  const target = menuTargetWindow();
  if (target) {
    emitToWindow(target, 'pichamber:open-mini-chat');
    return;
  }
  whenMainWindowReady(() => emitToWindow(state.mainWindow, 'pichamber:open-mini-chat'));
  await revealMainWindow();
};

const trayMenu = () => Menu.buildFromTemplate([
  { label: 'PiChamber', enabled: false },
  { type: 'separator' },
  { label: 'New Session', click: () => void openInMainWindow({}) },
  { label: 'New Mini Chat', click: () => void openMiniChat() },
  ...(isMac
    ? [
        { label: 'Show PiChamber', click: () => void revealMainWindow() },
        { type: 'separator' },
        { label: 'Quit PiChamber', click: () => app.quit() },
      ]
    : [
        { type: 'separator' },
        { label: 'Show Window', click: () => void revealMainWindow() },
        { label: 'Hide Window', click: hideMainWindow },
        { type: 'separator' },
        { label: 'Close', click: () => app.quit() },
      ]),
]);

export const setupTray = () => {
  if (state.tray || !isTrayEnabled()) return;
  const icon = trayIcon({ windowsTaskbarDark: isWindows && isWindowsTaskbarDarkAtStartup() });
  if (icon.isEmpty()) {
    log.warn('[electron] tray icon missing, skipping tray setup');
    return;
  }
  try {
    const tray = new Tray(icon);
    tray.setIgnoreDoubleClickEvents?.(true);
    tray.setToolTip('PiChamber');
    tray.setContextMenu(trayMenu());
    // Linux: left-click toggles so the panel icon stays useful when the window
    // is already open.
    if (isLinux) tray.on('click', () => void toggleMainWindow());
    if (isWindows) {
      tray.on('click', () => void revealMainWindow());
      nativeTheme.on('updated', () => {
        if (tray.isDestroyed()) return;
        tray.setImage(trayIcon({ windowsTaskbarDark: nativeTheme.shouldUseDarkColorsForSystemIntegratedUI }));
      });
    }
    state.tray = tray;
  } catch (error) {
    log.warn('[electron] failed to set up tray', error);
  }
};
