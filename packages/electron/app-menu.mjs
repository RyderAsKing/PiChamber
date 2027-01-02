// The application menu: the macOS menu bar, and the menu Windows and Linux open
// from the title bar. Renderer commands go out as `pichamber:menu-action`.

import { app, BrowserWindow, Menu, session, shell } from 'electron';

import { buildApplicationMenuTemplate } from './app-menu-template.mjs';
import { isMac } from './desktop-context.mjs';
import { relaunch } from './quit.mjs';
import { emitToAllWindows, emitToWindow, menuTargetWindow } from './window-utils.mjs';
import { openDefaultWindow } from './windows.mjs';

const dispatch = (name) => emitToWindow(menuTargetWindow(), 'pichamber:menu-action', name);

const copy = () => {
  BrowserWindow.getFocusedWindow()?.webContents.copy();
  dispatch('copy');
};

const clearCache = async () => {
  await session.defaultSession.clearStorageData();
  for (const browserWindow of BrowserWindow.getAllWindows()) browserWindow.webContents.reload();
};

export const setupApplicationMenu = () => Menu.setApplicationMenu(Menu.buildFromTemplate(buildApplicationMenuTemplate({
  isMac,
  appName: app.name,
  dispatch,
  copy,
  clearCache,
  relaunch,
  openDefaultWindow,
  toggleDevTools: () => menuTargetWindow()?.webContents.toggleDevTools(),
  checkForUpdates: () => emitToAllWindows('pichamber:check-for-updates'),
  openMiniChat: () => emitToWindow(menuTargetWindow(), 'pichamber:open-mini-chat'),
  reloadWebview: () => menuTargetWindow()?.webContents.reload(),
  openExternal: (url) => shell.openExternal(url),
})));

export const showApplicationMenu = (browserWindow) => {
  // Let Electron anchor the popup to the native click position. Renderer
  // client coordinates are relative to the web contents and are not
  // reliable screen coordinates on frameless Windows/Linux windows.
  Menu.getApplicationMenu()?.popup({ window: browserWindow });
};
