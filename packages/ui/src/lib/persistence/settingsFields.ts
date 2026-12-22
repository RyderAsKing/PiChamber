import type { DesktopSettings } from '@/lib/desktop';
import { sanitizeStarterRefs } from '@/lib/draftStarters';
import { setFilesViewShowGitignored } from '@/lib/filesViewShowGitignored';
import { isMonoFontOption, isUiFontOption } from '@/lib/fontOptions';
import { DEFAULT_OPEN_IN_APP_ID } from '@/lib/openInApps';
import { sanitizeCommandTriggers } from '@/lib/pi/command-triggers';
import { readProjectEntries } from '@/lib/projectEntries';
import { normalizePwaName } from '@/lib/pwaKeys';
import { isSessionRetentionDaysSetting } from '@/lib/sessionRetention';
import { isSidebarViewMode } from '@/lib/sidebarViewMode';
import { isTerminalShell } from '@/lib/terminalShell';
import { DEFAULT_DARK_THEME_ID, DEFAULT_LIGHT_THEME_ID } from '@/lib/theme/themes';
import { isWallpaper, isWallpaperImageVersion } from '@/lib/wallpaper';
import {
  DEFAULT_FOLLOW_UP_BEHAVIOR,
  isFollowUpBehavior,
  normalizeFollowUpBehavior,
  useMessageQueueStore,
} from '@/stores/messageQueueStore';
import { useUIStore } from '@/stores/useUIStore';
import { areSettingsValuesEqual } from './settingsEquality';

/** Turns a saved value into a usable one; undefined means there is none. */
type Read<T> = (value: unknown) => T | undefined;
type Fields = { [Key in keyof DesktopSettings]?: Read<DesktopSettings[Key]> };

const only = <T>(known: (value: unknown) => value is T): Read<T> => (value) => (known(value) ? value : undefined);
const oneOf = <T extends string>(...choices: T[]): Read<T> => (value) => choices.find((choice) => choice === value);
const orNull = <T>(read: Read<T>): Read<T | null> => (value) => (value === null ? null : read(value));

const flag = only((value): value is boolean => typeof value === 'boolean');
const number = only((value): value is number => Number.isFinite(value));
const text = only((value): value is string => typeof value === 'string' && value.length > 0);
const trimmed: Read<string> = (value) => (typeof value === 'string' ? value.trim() : undefined);
const word: Read<string> = (value) => trimmed(value)?.toLowerCase() || undefined;
const updateChannel = oneOf('stable', 'rc');

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const listOf = <T>(known: (value: unknown) => value is T, limit = Infinity): Read<T[]> => (value) =>
  Array.isArray(value) ? [...new Set(value.filter(known))].slice(0, limit) : undefined;
const isText = (value: unknown): value is string => text(value) !== undefined;
const texts = (limit?: number) => listOf(isText, limit);

const textByName: Read<Record<string, string>> = (value) =>
  isRecord(value)
    ? Object.fromEntries(
      Object.entries(value).map(([name, entry]) => [name.trim(), trimmed(entry) ?? '']).filter(([name, entry]) => name && entry),
    )
    : undefined;

const effortsByModel: Read<Record<string, string[]>> = (value) =>
  isRecord(value)
    ? Object.fromEntries(
      Object.entries(value).map(([model, efforts]) => [model, texts(5)(efforts) ?? []] as const).filter(([model, efforts]) => model && efforts.length),
    )
    : undefined;

/** Records whose named fields are all filled in, without repeats of any `unique` key. */
const rows = <Name extends string>(
  names: Name[],
  unique: Array<(row: Record<Name, string>) => string>,
  limit = Infinity,
): Read<Array<Record<Name, string>>> => (value) => {
  if (!Array.isArray(value)) return undefined;
  const seen = unique.map(() => new Set<string>());
  const kept: Array<Record<Name, string>> = [];
  for (const entry of value) {
    if (kept.length >= limit) break;
    if (!isRecord(entry)) continue;
    const row = Object.fromEntries(names.map((name) => [name, trimmed(entry[name]) ?? ''])) as Record<Name, string>;
    if (names.some((name) => !row[name]) || unique.some((key, index) => seen[index].has(key(row)))) continue;
    unique.forEach((key, index) => seen[index].add(key(row)));
    kept.push(row);
  }
  return kept;
};

const models = (limit: number) => rows(['providerID', 'modelID'], [(row) => `${row.providerID}/${row.modelID}`], limit);

/**
 * Settings held in the UI store under the same name. The store's initial value
 * is the default: what the document leaves out goes back to it.
 *
 * Only settings listed here and below are read, so a retired one that is still
 * in somebody's file cannot bring back what it used to do.
 */
const STORE_FIELDS = {
  autoDeleteEnabled: flag,
  autoSaveEnabled: flag,
  autoDeleteAfterDays: number,
  sessionRetentionAction: oneOf('archive', 'delete'),
  showDeletionDialog: flag,
  nativeNotificationsEnabled: flag,
  notificationMode: oneOf('always', 'hidden-only'),
  notifyOnCompletion: flag,
  notifyOnError: flag,
  notifyOnInputNeeded: flag,
  timeFormatPreference: oneOf('auto', '12h', '24h'),
  weekStartPreference: oneOf('auto', 'sunday', 'monday'),
  sidebarViewMode: only(isSidebarViewMode),
  sessionAutoArchiveAfterDays: only(isSessionRetentionDaysSetting),
  sessionAutoDeleteAfterDays: only(isSessionRetentionDaysSetting),
  expandedEditorToolbar: flag,
  wrapLinesByDefault: flag,
  draftStartersVisible: flag,
  draftWallpaper: only(isWallpaper),
  draftWallpaperMotion: flag,
  draftWallpaperPicture: flag,
  draftWallpaperInSessions: flag,
  // null is a saved "no picture", so it is kept rather than dropped.
  draftWallpaperImageVersion: orNull(only(isWallpaperImageVersion)),
  fontSize: number,
  terminalFontSize: number,
  terminalShell: only(isTerminalShell),
  terminalLoginShells: listOf(isTerminalShell),
  editorFontSize: number,
  uiFont: only(isUiFontOption),
  monoFont: only(isMonoFontOption),
  padding: number,
  inputBarOffset: number,
  shortcutOverrides: textByName,
  commandTriggers: sanitizeCommandTriggers,
  mobileKeyboardMode: oneOf('native', 'resize-content'),
  favoriteModels: models(50),
  // Hiding every model of a large catalog (OpenRouter lists hundreds) must
  // not push other providers' entries past the cap; the server's 2 MB
  // document limit is the real bound.
  hiddenModels: models(10_000),
  collapsedModelProviders: texts(),
  recentModels: models(10),
  recentAgents: texts(10),
  recentEfforts: effortsByModel,
  diffLayoutPreference: oneOf('dynamic', 'inline', 'side-by-side'),
  showAllAgentResponses: flag,
  gitChangesViewMode: oneOf('flat', 'tree'),
} satisfies Fields;

type StoreField = keyof typeof STORE_FIELDS;

/** Settings whose change in the UI store is the save. */
export const STORE_FIELD_NAMES = Object.keys(STORE_FIELDS) as StoreField[];

const OTHER_FIELDS = {
  themeId: text,
  useSystemTheme: flag,
  themeVariant: oneOf('light', 'dark'),
  lightThemeId: text,
  darkThemeId: text,
  lastDirectory: text,
  homeDirectory: text,
  desktopLanAccessEnabled: flag,
  desktopKeepAwakeEnabled: flag,
  desktopProcessPerformanceRecordingEnabled: flag,
  desktopMinimizeToTrayEnabled: flag,
  desktopMacMenuBarEnabled: flag,
  desktopUpdateChannel: updateChannel,
  serverUpdateChannel: updateChannel,
  projects: (value) => {
    const projects = readProjectEntries(value);
    return projects.length > 0 ? projects : undefined;
  },
  activeProjectId: text,
  pinnedDirectories: texts(),
  draftStarters: (value) => (Array.isArray(value) ? sanitizeStarterRefs(value) : undefined),
  draftStartersScheduleTaskAdded: flag,
  tunnelProvider: word,
  // Stored 'quick' modes from older versions are dropped: quick tunnels were
  // removed, and callers fall back to managed-remote instead.
  tunnelMode: (value) => oneOf('managed-remote', 'managed-local')(word(value)),
  tunnelBootstrapTtlMs: orNull(number),
  tunnelSessionTtlMs: number,
  managedLocalTunnelConfigPath: (value) => (trimmed(value) === '' ? null : orNull(trimmed)(value)),
  managedRemoteTunnelHostname: trimmed,
  managedRemoteTunnelToken: orNull(trimmed),
  managedRemoteTunnelPresets: (value) =>
    rows(['id', 'name', 'hostname'], [(row) => row.id, (row) => row.hostname.toLowerCase()])(value)
      ?.map((preset) => ({ ...preset, hostname: preset.hostname.toLowerCase() })),
  managedRemoteTunnelSelectedPresetId: (value) => trimmed(value) || undefined,
  managedRemoteTunnelPresetTokens: textByName,
  defaultModel: text,
  defaultVariant: text,
  smallModelUseDefault: flag,
  smallModelOverride: text,
  openInAppId: text,
  pwaAppName: (value) => (typeof value === 'string' ? normalizePwaName(value, '') : undefined),
  filesViewShowGitignored: flag,
} satisfies Fields;

const readers = Object.entries({ ...STORE_FIELDS, ...OTHER_FIELDS }) as Array<[string, Read<unknown>]>;

/** What a settings document holds that this version can use, or null when that is nothing. */
export const sanitizeWebSettings = (payload: unknown): DesktopSettings | null => {
  if (!isRecord(payload)) return null;
  const settings: Record<string, unknown> = {};
  for (const [key, read] of readers) {
    const value = read(payload[key]);
    if (value !== undefined) settings[key] = value;
  }
  if (isFollowUpBehavior(payload.followUpBehavior)) {
    settings.followUpBehavior = payload.followUpBehavior;
  } else if (typeof payload.queueModeEnabled === 'boolean') {
    settings.followUpBehavior = normalizeFollowUpBehavior(undefined, payload.queueModeEnabled);
  }
  return Object.keys(settings).length > 0 ? settings : null;
};

/** The document with a default for everything it leaves out. */
export const withDefaultSettings = (settings: DesktopSettings): DesktopSettings => {
  const defaults = useUIStore.getInitialState();
  return {
    ...Object.fromEntries(STORE_FIELD_NAMES.map((key) => [key, defaults[key]])),
    useSystemTheme: true,
    lightThemeId: DEFAULT_LIGHT_THEME_ID,
    darkThemeId: DEFAULT_DARK_THEME_ID,
    openInAppId: DEFAULT_OPEN_IN_APP_ID,
    followUpBehavior: DEFAULT_FOLLOW_UP_BEHAVIOR,
    // The store starts from this device's last mode, which is not the default.
    mobileKeyboardMode: 'resize-content',
    filesViewShowGitignored: false,
    ...settings,
  };
};

/** Puts what a settings document holds into the stores; what it leaves out stays as it is. */
export const applyDesktopUiPreferences = (document: DesktopSettings): void => {
  const settings = sanitizeWebSettings(document);
  if (!settings) return;
  const store = useUIStore.getState();
  for (const key of STORE_FIELD_NAMES) {
    const value = settings[key];
    if (value === undefined || areSettingsValuesEqual(value, store[key])) continue;
    // Some setters clamp the value or redraw the page, so a setting that has one goes through it.
    const set = store[`set${key[0].toUpperCase()}${key.slice(1)}` as keyof typeof store] as unknown;
    if (typeof set === 'function') set(value);
    else useUIStore.setState({ [key]: value });
  }
  if (settings.draftStarters && !areSettingsValuesEqual(settings.draftStarters, store.globalDraftStarters)) {
    store.setGlobalDraftStarters(settings.draftStarters);
  }
  if (settings.followUpBehavior && settings.followUpBehavior !== useMessageQueueStore.getState().followUpBehavior) {
    useMessageQueueStore.getState().setFollowUpBehavior(settings.followUpBehavior);
  }
  if (settings.filesViewShowGitignored !== undefined) {
    setFilesViewShowGitignored(settings.filesViewShowGitignored, { persist: false });
  }
};
