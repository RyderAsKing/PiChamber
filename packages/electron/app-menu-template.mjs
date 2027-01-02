// Pure builder for Electron's application menu template. Kept free of
// `electron` imports so it can be unit-tested directly under `node --test`.

const NEW_ISSUE_URL = 'https://github.com/RyderAsKing/PiChamber/issues/new';
const SEPARATOR = { type: 'separator' };

export function buildApplicationMenuTemplate({
  isMac,
  appName = 'PiChamber',
  dispatch,
  copy,
  clearCache,
  relaunch,
  openDefaultWindow,
  toggleDevTools,
  checkForUpdates,
  openMiniChat,
  reloadWebview,
  openExternal,
}) {
  // Show the shortcut hint on Windows/Linux while letting the renderer own the
  // (customizable) key binding. Electron's `registerAccelerator: false` is
  // Linux/Windows only — on macOS Cocoa still fires any menu `accelerator` as a
  // key equivalent and shadows user overrides/Clear — so omit `accelerator` on
  // macOS while keeping the menu click action.
  const hintOnly = (item) => {
    if (isMac) {
      const { accelerator: _accelerator, ...rest } = item;
      return rest;
    }
    return { ...item, registerAccelerator: false };
  };

  const action = (label, name, accelerator) => (
    accelerator
      ? { label, accelerator, click: () => dispatch(name) }
      : { label, click: () => dispatch(name) }
  );

  const devTools = {
    label: 'Toggle Developer Tools',
    accelerator: 'CmdOrCtrl+Alt+I',
    click: toggleDevTools,
  };

  const appMenu = {
    label: isMac ? appName : 'PiChamber',
    submenu: [
      action('About PiChamber', 'about'),
      { label: 'Check for Updates', click: checkForUpdates },
      SEPARATOR,
      hintOnly(action('Settings', 'settings', 'CmdOrCtrl+,')),
      { label: 'Reload Webview', click: reloadWebview },
      { label: 'Restart', click: relaunch },
      hintOnly(action('Command Palette', 'command-palette', 'CmdOrCtrl+P')),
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
      hintOnly(action('New Session', 'new-session', 'CmdOrCtrl+N')),
      ...(isMac
        ? [hintOnly({
            label: 'New Mini Chat',
            accelerator: 'Cmd+Alt+N',
            click: openMiniChat,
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
      hintOnly(action('Open Right Sidebar', 'open-right-sidebar', 'CmdOrCtrl+B')),
      SEPARATOR,
      hintOnly(action('Toggle Terminal Dock', 'toggle-terminal', 'CmdOrCtrl+J')),
      SEPARATOR,
      action('Light Theme', 'theme-light'),
      action('Dark Theme', 'theme-dark'),
      action('System Theme', 'theme-system'),
      SEPARATOR,
      hintOnly(action('Toggle Session Sidebar', 'toggle-sidebar', 'CmdOrCtrl+Alt+L')),
      action('Toggle Memory Debug', 'toggle-memory-debug'),
      SEPARATOR,
      { role: 'togglefullscreen' },
    ],
  };

  const goMenu = {
    label: 'Go',
    submenu: [
      // Leave Back/Forward without Ctrl+[/] accelerators so they do not shadow
      // the renderer's customizable favorite-model cycling shortcuts on Windows/Linux.
      action('Back', 'go-back'),
      action('Forward', 'go-forward'),
      SEPARATOR,
      action('Previous Session', 'previous-session', 'Alt+Up'),
      action('Next Session', 'next-session', 'Alt+Down'),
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
    click: () => void openExternal(`${NEW_ISSUE_URL}?template=${template}`),
  });

  const helpMenu = {
    label: 'Help',
    submenu: [
      hintOnly(action('Keyboard Shortcuts', 'help-dialog', 'CmdOrCtrl+.')),
      action('Show Diagnostics', 'download-logs', 'CmdOrCtrl+Shift+L'),
      ...(isMac ? [devTools] : []),
      SEPARATOR,
      { label: 'Clear Cache', click: () => void clearCache() },
      SEPARATOR,
      issueLink('Report a Bug', 'bug_report.yml'),
      issueLink('Request a Feature', 'feature_request.yml'),
    ],
  };

  return [
    appMenu,
    fileMenu,
    editMenu,
    viewMenu,
    ...(isMac ? [] : [goMenu]),
    windowMenu,
    helpMenu,
  ];
}
