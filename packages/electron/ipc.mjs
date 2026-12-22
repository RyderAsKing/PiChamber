// Desktop IPC. Every command runs with full main-process privileges, so this
// module decides which pages may call which command.

import { BrowserWindow, dialog, ipcMain, nativeTheme, shell, webContents } from 'electron';
import log from 'electron-log/main.js';
import fs from 'node:fs/promises';
import { mintOutsideFileGrant } from '@pi-chamber/web/server/lib/fs/routes.js';

import { PACKAGED_UI_ORIGIN, hmrUiUrl, isDev, isMac, state } from './desktop-context.mjs';
import { showApplicationMenu } from './app-menu.mjs';
import { findBrowserWebview } from './browser-webview.mjs';
import {
  computeBootOutcome,
  envServerUrl,
  getOrCreateInstallId,
  localRuntime,
  loginAndIssueClientToken,
  probeHost,
  readHostsConfig,
  readLocalClientToken,
  storedClientToken,
  writeHostsConfig,
} from './desktop-hosts.mjs';
import {
  closeDesktopNotification,
  notificationHostKey,
  setDockBadge,
  setWindowTarget,
  showDesktopNotification,
} from './desktop-notifications.mjs';
import { desktopSwitches } from './desktop-preferences.mjs';
import { checkForUpdates, downloadUpdate, getUpdateChannel, restartApp } from './desktop-updates.mjs';
import { originOfUrl } from './dock-badge.mjs';
import {
  LOCAL_HOST_ID,
  defaultRemoteHost,
  findHost,
  findHostByUrl,
  hostRuntime,
  hostWindowRuntime,
  normalizeHostUrl,
  sameOrigin,
  text,
  withoutCredentials,
} from './host-records.mjs';
import { detectLanAddress } from './local-server.mjs';
import { getInstalledApps, openInApp } from './open-in-app.mjs';
import { openExternalUrlIfSafe, validateLocalPath } from './path-open-utils.mjs';
import { launchDetached } from './process-launch.mjs';
import { mutateSettings } from './settings-store.mjs';
import { resolveThemeSource } from './splash.mjs';
import {
  minimizeWindow,
  openAppWindow,
  openInMainWindow,
  openMiniChatWindow,
  setMiniChatPinned,
  syncMainWindowRuntime,
} from './windows.mjs';

const MAX_CAPTURE_AREA = 4_000_000;

const capture = async (contents, rect) => {
  const image = await contents.capturePage(rect);
  return { mime: 'image/jpeg', base64: image.toJPEG(82).toString('base64'), ...image.getSize() };
};

const captureWindowRect = (browserWindow, args) => {
  const bounds = browserWindow.getContentBounds();
  const integer = (value, minimum) => Number.isFinite(value) ? Math.max(minimum, Math.floor(value)) : minimum;
  const x = Math.min(integer(args.x, 0), Math.max(0, bounds.width - 1));
  const y = Math.min(integer(args.y, 0), Math.max(0, bounds.height - 1));
  const width = Math.min(integer(args.width, 1), Math.max(1, bounds.width - x));
  const height = Math.min(integer(args.height, 1), Math.max(1, bounds.height - y));
  if (width * height > MAX_CAPTURE_AREA) throw new Error('Capture area is too large');
  return capture(browserWindow.webContents, { x, y, width, height });
};

const openWithSystem = async (targetPath) => {
  const error = await shell.openPath(targetPath);
  if (error) throw new Error(`Failed to open path: ${error}`);
};

const saveHosts = async (input = {}) => {
  await writeHostsConfig(input);
  const config = readHostsConfig();
  if (!envServerUrl()) {
    const host = defaultRemoteHost(config);
    if (host?.apiUrl) state.runtime = hostRuntime(host);
    else if (config.defaultHostId === LOCAL_HOST_ID) state.runtime = localRuntime();
  }
  state.bootOutcome = computeBootOutcome(config);
  syncMainWindowRuntime();
};

const openWindowAtUrl = ({ url, clientToken, requestHeaders }) => {
  const apiBaseUrl = normalizeHostUrl(url);
  if (!apiBaseUrl) throw new Error('Invalid URL');
  const config = readHostsConfig();
  openAppWindow({
    apiBaseUrl,
    clientToken: text(clientToken) || storedClientToken(apiBaseUrl, config),
    requestHeaders: requestHeaders || findHostByUrl(config, apiBaseUrl)?.requestHeaders,
  });
};

// Each handler gets the page's arguments and `{ browserWindow, sender, isLocal }`.
const COMMANDS = {
  desktop_start_window_drag: () => {},
  desktop_is_window_fullscreen: (_args, { browserWindow }) => browserWindow.isFullScreen(),
  desktop_set_window_title: ({ title }, { browserWindow }) => {
    if (typeof title === 'string') browserWindow.setTitle(title);
  },
  desktop_close_current_window: (_args, { browserWindow }) => browserWindow.close(),
  desktop_minimize_current_window: (_args, { browserWindow }) => minimizeWindow(browserWindow),
  desktop_toggle_current_window_maximized: (_args, { browserWindow }) => {
    if (browserWindow.isMaximized()) browserWindow.unmaximize();
    else browserWindow.maximize();
    return { maximized: browserWindow.isMaximized() };
  },
  desktop_get_current_window_state: (_args, { browserWindow }) => ({ maximized: browserWindow.isMaximized() }),
  desktop_show_app_menu: (_args, { browserWindow }) => showApplicationMenu(browserWindow),
  desktop_set_window_theme: (args) => {
    nativeTheme.themeSource = resolveThemeSource(args);
  },
  desktop_capture_page_rect: (args, { browserWindow }) => captureWindowRect(browserWindow, args),
  desktop_browser_capture_page: ({ webContentsId }) => (
    capture(findBrowserWebview(webContents, BrowserWindow, webContentsId))
  ),

  desktop_new_window_at_url: openWindowAtUrl,
  desktop_new_window_for_host: ({ hostId }) => {
    const host = findHost(readHostsConfig(), text(hostId));
    if (!host) throw new Error('Host not found');
    openAppWindow(hostWindowRuntime(host));
  },
  desktop_open_session_mini_chat_window: (args, { browserWindow }) => {
    if (!text(args.sessionId)) throw new Error('Session id is required');
    return openMiniChatWindow(browserWindow, args);
  },
  desktop_open_draft_mini_chat_window: ({ sessionId: _sessionId, ...args }, { browserWindow }) => (
    openMiniChatWindow(browserWindow, args)
  ),
  desktop_set_window_pinned: ({ pinned }, { browserWindow }) => setMiniChatPinned(browserWindow, pinned === true),
  desktop_get_window_pinned: (_args, { browserWindow }) => ({ pinned: browserWindow.isAlwaysOnTop() }),
  desktop_focus_main_window: async ({ sessionId, directory }) => {
    await openInMainWindow({ sessionId: text(sessionId), directory: text(directory) });
    return { focused: true };
  },

  desktop_hosts_get: (_args, { isLocal }) => {
    const config = readHostsConfig();
    return {
      ...config,
      hosts: isLocal ? config.hosts : config.hosts.map(withoutCredentials),
      localOrigin: state.localUrl,
    };
  },
  desktop_hosts_set: ({ input }) => saveHosts(input),
  desktop_host_probe: ({ url, clientToken, requestHeaders, expectedServerId }, { isLocal }) => {
    // A remote page was not given the credentials, so they are added here.
    const saved = isLocal ? null : findHostByUrl(readHostsConfig(), url);
    return probeHost({ url, clientToken, requestHeaders, expectedServerId, ...saved && {
      ...hostRuntime(saved),
      expectedServerId: saved.serverId || saved.relay?.serverId,
    } });
  },
  desktop_remote_password_login: loginAndIssueClientToken,
  desktop_local_client_token_get: readLocalClientToken,
  desktop_install_id_get: getOrCreateInstallId,
  desktop_get_lan_address: detectLanAddress,

  desktop_set_window_session: ({ sessionId, directory, hostKey, apiBaseUrl }, { browserWindow, sender, isLocal }) => {
    setWindowTarget(sender, {
      sessionId: text(sessionId),
      directory: text(directory),
      hostKey: hostKey ?? apiBaseUrl,
      isMiniChat: browserWindow.__ocMiniChat === true,
      isLocal,
    });
  },
  desktop_notify: (args, { sender }) => showDesktopNotification(args, { hostKey: notificationHostKey(sender) }),
  desktop_notification_close: ({ tag }) => closeDesktopNotification(text(tag)),
  desktop_tray_update: ({ dockBadgeCount }, { sender }) => setDockBadge(sender, dockBadgeCount),

  desktop_save_markdown_file: async ({ defaultFileName, content }, { browserWindow }) => {
    const defaultPath = text(defaultFileName);
    if (!defaultPath) throw new Error('Default file name is required');
    const { canceled, filePath } = await dialog.showSaveDialog(browserWindow, {
      defaultPath,
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (canceled || !filePath) return null;
    await fs.writeFile(filePath, typeof content === 'string' ? content : '', 'utf8');
    return filePath;
  },
  desktop_open_path: async ({ path: targetPath, app: appName }) => {
    const validated = await validateLocalPath(targetPath);
    if (isMac && text(appName)) await launchDetached('open', ['-a', text(appName), validated.path]);
    else await openWithSystem(validated.path);
  },
  desktop_open_external_url: async ({ url }) => {
    if (!await openExternalUrlIfSafe(shell, text(url))) throw new Error('Only HTTP URLs can be opened externally');
  },
  desktop_reveal_path: async ({ path: targetPath }) => {
    const validated = await validateLocalPath(targetPath);
    if (validated.stats.isDirectory()) await openWithSystem(validated.path);
    else shell.showItemInFolder(validated.path);
  },
  desktop_open_in_app: ({ projectPath, appId, appName }) => (
    openInApp({ targetPath: projectPath, targetKind: 'project', appId, appName })
  ),
  desktop_open_file_in_app: ({ filePath, appId, appName }) => (
    openInApp({ targetPath: filePath, targetKind: 'file', appId, appName })
  ),
  desktop_get_installed_apps: getInstalledApps,

  desktop_get_update_channel: getUpdateChannel,
  desktop_set_update_channel: async ({ channel }) => {
    if (channel !== 'stable' && channel !== 'rc') throw new Error('Invalid desktop update channel');
    await mutateSettings((settings) => {
      settings.desktopUpdateChannel = channel;
    });
    return getUpdateChannel();
  },
  desktop_check_for_updates: checkForUpdates,
  desktop_download_and_install_update: downloadUpdate,
  desktop_restart: restartApp,
};

for (const [name, { get, set }] of Object.entries(desktopSwitches)) {
  COMMANDS[`desktop_get_${name}`] = get;
  COMMANDS[`desktop_set_${name}`] = ({ enabled }) => set(enabled === true);
}

// The preload is injected into every page a window shows, including remote
// hosts the user switches to. Commands fall into two buckets by capability:
// window and host-switcher operations are safe for any page (which then sees
// hosts without their credentials), while files,
// shell.openPath, app scans, relaunch and dialogs are for local pages only —
// even the user's own remote UI doesn't need them, and a compromised remote
// must not reach them.
const COMMANDS_SAFE_FOR_REMOTE = new Set([
  'desktop_hosts_get',
  'desktop_host_probe',
  'desktop_new_window_at_url',
  'desktop_new_window_for_host',
  'desktop_set_window_title',
  'desktop_set_window_session',
  'desktop_set_window_theme',
  'desktop_is_window_fullscreen',
  'desktop_start_window_drag',
  'desktop_minimize_current_window',
  'desktop_toggle_current_window_maximized',
  'desktop_close_current_window',
  'desktop_get_current_window_state',
  'desktop_get_lan_address',
  'desktop_capture_page_rect',
  'desktop_tray_update',
]);

const isLocalSender = (sender) => {
  const url = sender.getURL();
  return url.startsWith(`${PACKAGED_UI_ORIGIN}/`)
    // Electron dev renders from Vite while the local API is served on a
    // separate port. This exact loopback HMR origin is trusted only in dev.
    || (isDev && sameOrigin(url, hmrUiUrl()))
    || sameOrigin(url, state.localUrl);
};

const requireLocalSender = (sender, what) => {
  if (isLocalSender(sender)) return;
  log.warn(`[ipc] rejected ${what} from non-local origin: ${originOfUrl(sender.getURL()) || '(unknown)'}`);
  throw new Error('IPC not available for this origin');
};

const chooseFiles = async (browserWindow, options) => {
  const filters = Array.isArray(options.filters) ? options.filters.map((filter) => ({
    name: text(filter?.name) || 'Files',
    extensions: (Array.isArray(filter?.extensions) ? filter.extensions : []).filter(text),
  })) : undefined;
  const { canceled, filePaths } = await dialog.showOpenDialog(browserWindow, {
    title: text(options.title) || undefined,
    defaultPath: text(options.defaultPath) || undefined,
    filters,
    properties: [
      options.directory ? 'openDirectory' : 'openFile',
      ...(options.multiple ? ['multiSelections'] : []),
      'createDirectory',
    ],
  });
  if (canceled) return null;
  const chosen = options.returnGrant
    ? await Promise.all(filePaths.map((filePath) => describeChosenPath(filePath, options)))
    : filePaths;
  return options.multiple ? chosen : chosen[0] || null;
};

/** A chosen path, with a grant to read it when it is a file outside every project. */
const describeChosenPath = async (filePath, { directory }) => {
  if (directory) return { path: filePath };
  try {
    return await mintOutsideFileGrant(filePath);
  } catch (error) {
    log.warn(`[ipc] failed to mint outside file grant: ${error.message}`);
    return { path: filePath };
  }
};

export const registerIpc = () => {
  ipcMain.handle('pichamber:invoke', async (event, command, args) => {
    const { sender } = event;
    if (!COMMANDS_SAFE_FOR_REMOTE.has(command)) requireLocalSender(sender, command);
    if (!Object.hasOwn(COMMANDS, command)) throw new Error(`Unknown desktop command: ${command}`);
    const browserWindow = BrowserWindow.fromWebContents(sender);
    if (!browserWindow) throw new Error('Window is not available');
    return await COMMANDS[command](args || {}, { browserWindow, sender, isLocal: isLocalSender(sender) }) ?? null;
  });
  ipcMain.handle('pichamber:dialog:open', (event, options) => {
    requireLocalSender(event.sender, 'dialog:open');
    return chooseFiles(BrowserWindow.fromWebContents(event.sender), options || {});
  });
  ipcMain.handle('pichamber:file:grant-existing', (event, filePath) => {
    requireLocalSender(event.sender, 'file:grant-existing');
    return mintOutsideFileGrant(filePath);
  });
};
