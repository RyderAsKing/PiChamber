// The application menu: the macOS menu bar, and the menu Windows and Linux open
// from the title bar. Renderer commands go out as `pichamber:menu-action`.

import { app, BrowserWindow, Menu, session, shell } from 'electron';

import { isMac } from './desktop-context.mjs';
import { relaunch } from './quit.mjs';
import { emitToAllWindows, emitToWindow, menuTargetWindow } from './window-utils.mjs';
import { openDefaultWindow } from './windows.mjs';

const NEW_ISSUE_URL = 'https://github.com/RyderAsKing/PiChamber/issues/new';
const SEPARATOR = { type: 'separator' };

const dispatch = (name) => emitToWindow(menuTargetWindow(), 'pichamber:menu-action', name);

const action = (label, name, accelerator) => (
  accelerator
    ? { label, accelerator, click: () => dispatch(name) }
    : { label, click: () => dispatch(name) }
);

// Show the shortcut hint but let the renderer own the (customizable) key
// binding, which would otherwise run twice.
const hintOnly = (item) => ({ ...item, registerAccelerator: false });

const copy = () => {
  BrowserWindow.getFocusedWindow()?.webContents.copy();
  dispatch('copy');
};

const clearCache = async () => {
  await session.defaultSession.clearStorageData();
  for (const browserWindow of BrowserWindow.getAllWindows()) browserWindow.webContents.reload();
};

const devTools = {
  label: 'Toggle Developer Tools',
  accelerator: 'CmdOrCtrl+Alt+I',
  click: () => menuTargetWindow()?.webContents.toggleDevTools(),
};

const appMenu = {
  label: isMac ? app.name : 'PiChamber',
  submenu: [
    action('About PiChamber', 'about'),
    { label: 'Check for Updates', click: () => emitToAllWindows('pichamber:check-for-updates') },
    SEPARATOR,
    action('Settings', 'settings', 'CmdOrCtrl+,'),
    { label: 'Reload Webview', click: () => menuTargetWindow()?.webContents.reload() },
    { label: 'Restart', click: relaunch },
    action('Command Palette', 'command-palette', 'CmdOrCtrl+P'),
    SEPARATOR,
    ...(isMac
      ? [{ role: 'services' }, SEPARATOR, { role: 'hide' }, { role: 'hideOthers' }, SEPARATOR]
      : []),
    { role: 'quit' },
  ],
};

const fileMenu = {
  label: 'File',
  submenu: [
    { label: 'New Window', accelerator: 'CmdOrCtrl+Shift+Alt+N', click: openDefaultWindow },
    SEPARATOR,
    action('New Session', 'new-session', 'CmdOrCtrl+N'),
    ...(isMac
      ? [hintOnly({
          label: 'New Mini Chat',
          accelerator: 'Cmd+Alt+N',
          click: () => emitToWindow(menuTargetWindow(), 'pichamber:open-mini-chat'),
        })]
      : []),
    SEPARATOR,
    action('Add Workspace', 'change-workspace'),
    SEPARATOR,
    { role: isMac ? 'close' : 'quit' },
  ],
};

const editMenu = {
  label: 'Edit',
  submenu: [
    { role: 'undo' },
    { role: 'redo' },
    SEPARATOR,
    { role: 'cut' },
    { label: 'Copy', accelerator: 'CmdOrCtrl+C', click: copy },
    hintOnly(action('Add Selection to Chat', 'add-selection-to-chat', 'CmdOrCtrl+L')),
    { role: 'paste' },
    { role: 'selectAll' },
  ],
};

const viewMenu = {
  label: 'View',
  submenu: [
    ...(isMac ? [] : [{ role: 'reload' }, { role: 'forceReload' }, devTools, SEPARATOR]),
    action('Open Right Sidebar', 'open-right-sidebar', 'CmdOrCtrl+B'),
    SEPARATOR,
    action('Toggle Terminal Dock', 'toggle-terminal', 'CmdOrCtrl+J'),
    SEPARATOR,
    action('Light Theme', 'theme-light'),
    action('Dark Theme', 'theme-dark'),
    action('System Theme', 'theme-system'),
    SEPARATOR,
    action('Toggle Session Sidebar', 'toggle-sidebar', 'CmdOrCtrl+Alt+L'),
    action('Toggle Memory Debug', 'toggle-memory-debug'),
    SEPARATOR,
    { role: 'togglefullscreen' },
  ],
};

const goMenu = {
  label: 'Go',
  submenu: [
    action('Back', 'go-back', 'Ctrl+['),
    action('Forward', 'go-forward', 'Ctrl+]'),
    SEPARATOR,
    // Electron's `registerAccelerator: false` is Linux/Windows only; omit the
    // accelerator on macOS so Cocoa cannot bypass renderer yield rules or overrides.
    isMac ? action('Previous Session', 'previous-session') : hintOnly(action('Previous Session', 'previous-session', 'Alt+Up')),
    isMac ? action('Next Session', 'next-session') : hintOnly(action('Next Session', 'next-session', 'Alt+Down')),
    SEPARATOR,
    action('Previous Project', 'previous-project', 'Ctrl+Alt+Up'),
    action('Next Project', 'next-project', 'Ctrl+Alt+Down'),
  ],
};

const windowMenu = {
  label: 'Window',
  submenu: [{ role: 'minimize' }, { role: isMac ? 'zoom' : 'togglefullscreen' }, SEPARATOR, { role: 'close' }],
};

const issueLink = (label, template) => ({
  label,
  click: () => void shell.openExternal(`${NEW_ISSUE_URL}?template=${template}`),
});

const helpMenu = {
  label: 'Help',
  submenu: [
    action('Keyboard Shortcuts', 'help-dialog', 'CmdOrCtrl+.'),
    action('Show Diagnostics', 'download-logs', 'CmdOrCtrl+Shift+L'),
    ...(isMac ? [devTools] : []),
    SEPARATOR,
    { label: 'Clear Cache', click: () => void clearCache() },
    SEPARATOR,
    issueLink('Report a Bug', 'bug_report.yml'),
    issueLink('Request a Feature', 'feature_request.yml'),
  ],
};

export const setupApplicationMenu = () => Menu.setApplicationMenu(Menu.buildFromTemplate([
  appMenu,
  fileMenu,
  editMenu,
  viewMenu,
  ...(isMac ? [] : [goMenu]),
  windowMenu,
  helpMenu,
]));

export const showApplicationMenu = (browserWindow) => {
  // Let Electron anchor the popup to the native click position. Renderer
  // client coordinates are relative to the web contents and are not
  // reliable screen coordinates on frameless Windows/Linux windows.
  Menu.getApplicationMenu()?.popup({ window: browserWindow });
};
