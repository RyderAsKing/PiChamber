import {
  canUseElectronDesktopIPC,
  getDesktopBridge,
  hasDesktopInvoke,
  invokeDesktop,
  isDesktopLocalOriginActive,
} from './desktopBridge';
import type {
  CloseToTrayStatus,
  FetchDesktopInstalledAppsResult,
  InstalledDesktopAppInfo,
  KeepAwakeStatus,
  LaunchAtLoginStatus,
  MinimizeToTrayStatus,
  ProcessPerformanceRecordingStatus,
  UpdateInfo,
  UpdateProgress,
} from './desktopTypes';

type SystemStatus = { supported: boolean; enabled: boolean; active?: boolean };

/** Reads one of the app's system settings, or changes it. Null when the app cannot say how it stands. */
const askStatus = async <Status extends SystemStatus>(
  verb: 'get' | 'set', setting: string, args?: { enabled: boolean }, tellsIfActive = false,
): Promise<Status | null> => {
  if (!canUseElectronDesktopIPC()) return null;
  try {
    const status = await invokeDesktop<Status>(`desktop_${verb}_${setting}`, args);
    const isComplete = typeof status?.supported === 'boolean' && typeof status.enabled === 'boolean'
      && (!tellsIfActive || typeof status.active === 'boolean');
    return isComplete ? status : null;
  } catch (error) {
    console.warn(`Failed to ${verb} ${setting.replaceAll('_', ' ')}`, error);
    return null;
  }
};

export const getDesktopLaunchAtLogin = () => askStatus<LaunchAtLoginStatus>('get', 'launch_at_login');
export const setDesktopLaunchAtLogin = (enabled: boolean) => askStatus<LaunchAtLoginStatus>('set', 'launch_at_login', { enabled });

export const getDesktopMinimizeToTray = () => askStatus<MinimizeToTrayStatus>('get', 'minimize_to_tray');
export const setDesktopMinimizeToTray = (enabled: boolean) => askStatus<MinimizeToTrayStatus>('set', 'minimize_to_tray', { enabled });

export const getDesktopCloseToTray = () => askStatus<CloseToTrayStatus>('get', 'close_to_tray');
export const setDesktopCloseToTray = (enabled: boolean) => askStatus<CloseToTrayStatus>('set', 'close_to_tray', { enabled });

export const getDesktopKeepAwake = () => askStatus<KeepAwakeStatus>('get', 'keep_awake', undefined, true);
export const setDesktopKeepAwake = (enabled: boolean) => askStatus<KeepAwakeStatus>('set', 'keep_awake', { enabled }, true);

export const getDesktopProcessPerformanceRecording = () => askStatus<ProcessPerformanceRecordingStatus>('get', 'process_performance_recording', undefined, true);
export const setDesktopProcessPerformanceRecording = (enabled: boolean) => askStatus<ProcessPerformanceRecordingStatus>('set', 'process_performance_recording', { enabled }, true);

/** Files and apps on this computer belong to the server that runs on it. */
export const canRequestNativeDirectoryAccess = (): boolean => hasDesktopInvoke() && isDesktopLocalOriginActive();

type FileAccessResult = { success: boolean; path?: string; outsideFileGrant?: string; error?: string };

const accessFailure = (what: string, error: unknown): FileAccessResult => {
  console.warn(`Failed to request ${what} access`, error);
  return { success: false, error: error instanceof Error ? error.message : String(error) };
};

const readFileGrant = (selected: unknown): { path?: string; outsideFileGrant?: string } => {
  const { path, outsideFileGrant } = (selected ?? {}) as { path?: unknown; outsideFileGrant?: unknown };
  return {
    path: typeof path === 'string' && path ? path : undefined,
    outsideFileGrant: typeof outsideFileGrant === 'string' && outsideFileGrant ? outsideFileGrant : undefined,
  };
};

export const requestDirectoryAccess = async (directoryPath: string): Promise<FileAccessResult> => {
  if (!canRequestNativeDirectoryAccess()) return { success: false, error: 'Native directory picker not available' };
  try {
    const selected = await getDesktopBridge()?.openDialog?.({
      directory: true,
      multiple: false,
      title: 'Select working directory',
      ...(directoryPath ? { defaultPath: directoryPath } : {}),
    });
    if (!selected || typeof selected !== 'string') return { success: false, error: 'Directory selection cancelled' };
    return { success: true, path: selected };
  } catch (error) {
    return accessFailure('directory', error);
  }
};

export const requestFileAccess = async (
  options: { filters?: Array<{ name: string; extensions: string[] }> } = {},
): Promise<FileAccessResult> => {
  if (!canRequestNativeDirectoryAccess()) return { success: false, error: 'Native file picker not available' };
  try {
    const selected = await getDesktopBridge()?.openDialog?.({
      directory: false,
      multiple: false,
      title: 'Select file',
      returnGrant: true,
      ...options,
    });
    if (selected && typeof selected === 'string') return { success: true, path: selected };
    const { path, outsideFileGrant } = readFileGrant(selected);
    return path ? { success: true, path, outsideFileGrant } : { success: false, error: 'File selection cancelled' };
  } catch (error) {
    return accessFailure('file', error);
  }
};

export const requestExistingFileAccess = async (path: string): Promise<FileAccessResult> => {
  if (!canRequestNativeDirectoryAccess()) return { success: false, error: 'Native file access not available' };
  try {
    const granted = readFileGrant(await getDesktopBridge()?.grantFileAccess?.(path.trim()));
    if (!granted.path || !granted.outsideFileGrant) return { success: false, error: 'File access was not granted' };
    return { success: true, ...granted };
  } catch (error) {
    return accessFailure('existing file', error);
  }
};

export const getDesktopUpdateChannel = async (): Promise<'stable' | 'rc'> => {
  if (!hasDesktopInvoke()) return 'stable';
  const channel = await invokeDesktop<unknown>('desktop_get_update_channel');
  return channel === 'rc' ? 'rc' : 'stable';
};

export const setDesktopUpdateChannel = async (channel: 'stable' | 'rc'): Promise<'stable' | 'rc'> => {
  if (!hasDesktopInvoke()) throw new Error('Desktop update settings are unavailable.');
  const saved = await invokeDesktop<unknown>('desktop_set_update_channel', { channel });
  if (saved !== 'stable' && saved !== 'rc') throw new Error('Unable to save the desktop update channel.');
  return saved;
};

export const checkForDesktopUpdates = (): Promise<UpdateInfo | null> => invokeDesktop<UpdateInfo>('desktop_check_for_updates');

type UpdateProgressEvent = {
  event?: 'Started' | 'Progress' | 'Finished';
  data?: { contentLength?: number | null; downloaded?: number; total?: number };
};

export const downloadDesktopUpdate = async (onProgress: (progress: UpdateProgress) => void): Promise<boolean> => {
  if (!hasDesktopInvoke()) return false;

  let progress: UpdateProgress = { downloaded: 0 };
  const unlisten = await getDesktopBridge()?.listen?.('pichamber:update-progress', ({ payload }) => {
    const { event, data } = (payload ?? {}) as UpdateProgressEvent;
    if (!event) return;
    if (event === 'Started') progress = { downloaded: 0, total: data?.contentLength ?? undefined };
    if (event === 'Progress') progress = { downloaded: data?.downloaded ?? progress.downloaded, total: data?.total ?? progress.total };
    onProgress(progress);
  });
  try {
    await invokeDesktop('desktop_download_and_install_update');
    return true;
  } finally {
    unlisten?.();
  }
};

export const restartDesktopApp = async (): Promise<boolean> => {
  if (!hasDesktopInvoke()) {
    return false;
  }

  try {
    await invokeDesktop('desktop_restart');
    return true;
  } catch (error) {
    console.warn('Failed to restart desktop app', error);
    return false;
  }
};

export const getDesktopLanAddress = async (): Promise<string | null> => {
  if (!canRequestNativeDirectoryAccess()) return null;
  try {
    return (await invokeDesktop<string>('desktop_get_lan_address'))?.trim() || null;
  } catch (error) {
    console.warn('Failed to get desktop LAN address', error);
    return null;
  }
};

/** Runs a command on this computer's files. False when it is out of reach, refused, or missing a value. */
const openOnComputer = async (command: string, values: Record<string, string>, app?: string | null): Promise<boolean> => {
  const args = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, value.trim()]));
  if (!canRequestNativeDirectoryAccess() || Object.values(args).includes('')) return false;
  try {
    await invokeDesktop(command, app === undefined ? args : { ...args, app: app?.trim() || undefined });
    return true;
  } catch (error) {
    console.warn(`Failed to run ${command}`, error);
    return false;
  }
};

export const openDesktopPath = (path: string, app: string | null = null): Promise<boolean> =>
  openOnComputer('desktop_open_path', { path }, app);

export const revealDesktopPath = async (path: string): Promise<boolean> =>
  await openOnComputer('desktop_reveal_path', { path }) || openDesktopPath(path);

export const openDesktopProjectInApp = (projectPath: string, appId: string, appName: string): Promise<boolean> =>
  openOnComputer('desktop_open_in_app', { projectPath, appId, appName });

export const openDesktopFileInApp = (filePath: string, appId: string, appName: string): Promise<boolean> =>
  openOnComputer('desktop_open_file_in_app', { filePath, appId, appName });

/** Resolves with the saved file's path; null when it was not saved. */
export const saveDesktopMarkdownFile = async (defaultFileName: string, content: string): Promise<string | null> => {
  if (!canRequestNativeDirectoryAccess()) return null;
  try {
    return await invokeDesktop<string>('desktop_save_markdown_file', { defaultFileName, content }) || null;
  } catch (error) {
    console.warn('Failed to save markdown file', error);
    return null;
  }
};

export const fetchDesktopInstalledApps = async (
  apps: string[],
  force?: boolean,
): Promise<FetchDesktopInstalledAppsResult> => {
  const failed = { apps: [], success: false, hasCache: false, isCacheStale: false };
  if (!canRequestNativeDirectoryAccess()) return failed;
  try {
    const answer = await invokeDesktop<{
      apps?: Array<Partial<InstalledDesktopAppInfo> | null>;
      hasCache?: boolean;
      isCacheStale?: boolean;
      supported?: boolean;
    }>('desktop_get_installed_apps', { apps, force: force === true ? true : undefined });
    if (answer?.supported === false) return { ...failed, success: true };
    if (!Array.isArray(answer?.apps)) return failed;
    return {
      // The list comes from a cache file older versions of the app may have written.
      apps: answer.apps.flatMap((app) => (app?.name ? [{ name: app.name, iconDataUrl: app.iconDataUrl ?? null }] : [])),
      success: true,
      hasCache: answer.hasCache === true,
      isCacheStale: answer.isCacheStale === true,
    };
  } catch (error) {
    console.warn('Failed to fetch installed apps', error);
    return failed;
  }
};
