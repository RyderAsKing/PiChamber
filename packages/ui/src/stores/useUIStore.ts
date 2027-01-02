import { create } from 'zustand';
import { devtools, persist } from 'zustand/middleware';
import { createDeferredSafeJSONStorage } from './utils/safeStorage';
import { SEMANTIC_TYPOGRAPHY, getTypographyVariable, type SemanticTypographyKey } from '@/lib/typography';
import type { ShortcutCombo } from '@/lib/shortcuts';
import type { CommandTrigger } from '@/lib/pi/command-triggers';
import type { DraftStarterRef } from '@/lib/draftStarters';
import { DEFAULT_MONO_FONT, DEFAULT_UI_FONT, type MonoFontOption, type UiFontOption } from '@/lib/fontOptions';
import { getStoredMobileKeyboardMode, type MobileKeyboardMode } from '@/lib/mobileKeyboardMode';
import type { TerminalShell } from '@/lib/api/types';
import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { isFilePathWithinDirectory, toAbsoluteFilePath } from '@/lib/path-utils';
import { DEFAULT_SIDEBAR_VIEW_MODE, type SidebarViewMode } from '@/lib/sidebarViewMode';
import { DEFAULT_WALLPAPER, isWallpaper, type Wallpaper } from '@/lib/wallpaper';
import { isSessionRetentionDaysSetting } from '@/lib/sessionRetention';
import { useFilesViewTabsStore } from './useFilesViewTabsStore';
import {
  type PendingDiffScope,
  type ContextPanelMode,
  type ContextPanelTab,
  type ContextPanelTabDescriptor,
  type ContextPanelDirectoryState,
  type BrowserRoute,
  normalizeContextPanelDirectoryKey,
  clampContextPanelWidth,
  mostRecentContextPanelTab,
  normalizeContextTargetPath,
  normalizePendingDiffScope,
  touchContextPanelState,
  upsertContextPanelTab,
  closeContextPanelTab,
  reorderContextPanelTabs,
  sanitizeContextPanelByDirectory,
  clampContextPanelRoots,
  BROWSER_TAB_ID,
  updateBrowserTabPages,
  buildContextPanelTabID,
  AGENTS_PANEL_RAIL_ID,
  LEGACY_AGENTS_MODE,
} from './ui/contextPanel';
import {
  activateBrowserPage,
  closeBrowserPage,
  openBrowserPage,
  openBrowserPopup,
  updateBrowserPage,
  type BrowserPagePatch,
  type BrowserPages,
  type BrowserPageTarget,
} from './ui/browserPages';
import { sanitizeGitHubSelectionByDirectory, clampGitHubSelectionRoots } from './ui/githubSelection';

export type { PendingDiffScope, ContextPanelMode };
export { normalizeContextPanelDirectoryKey };

export type ChatLinkTarget = 'system' | 'pichamber';
export type TimeFormatPreference = 'auto' | '12h' | '24h';
type ModelRef = { providerID: string; modelID: string };

const LEFT_SIDEBAR_MIN_WIDTH = 280;
const MAX_HIDDEN_RAIL_PANELS = 200;

interface UIValues {
  isSidebarOpen: boolean;
  /** The window got too narrow for the open sidebar, so it is closed until there is room again. */
  sidebarWaitsForRoom: boolean;
  sidebarWidth: number;
  hasManuallyResizedLeftSidebar: boolean;
  contextPanelByDirectory: Record<string, ContextPanelDirectoryState>;
  contextRailOrder: string[];
  /** Panel rail ids the user hid from the rail; the Extensions panel still lists them. */
  contextRailHidden: string[];
  contextEditorTreeVisible: boolean;
  contextEditorTreeWidth: number;
  /**
   * A folder the Files tree should show: set by the open file's path bar,
   * consumed (cleared) by the tree once it has expanded to it. Not persisted.
   */
  fileTreeReveal: { path: string; nonce: number } | null;
  /**
   * The file tab a file's Changes button left for the Git panel, so that panel
   * can offer the way back. `focusPath` narrows the panel to that file's diff
   * until Show all changes clears it. Cleared once the panel shows anything
   * else. Not persisted.
   */
  gitReturnToFile: { directory: string; tabId: string; focusPath: string | null } | null;
  // Desktop app only: the last route picked for a browser page; new pages
  // start with it. null means the runtime default (see resolveBrowserRoute).
  browserRoutePreference: BrowserRoute | null;
  // Where a plain click on a web link in chat opens. Modifier and middle
  // clicks always use the system browser.
  chatLinkTarget: ChatLinkTarget;
  /** Persisted per-directory `host/owner/repo` pick for the GitHub surfaces. */
  githubSelectedRepoByDirectory: Record<string, string>;
  isSessionDropdownOpen: boolean;
  pendingDiffFile: string | null;
  pendingDiffStaged: boolean;
  pendingDiffScope: PendingDiffScope | null;
  pendingFileNavigation: { path: string; line: number; column: number } | null;
  pendingFileFocusPath: string | null;
  /** The server and folder that the pending file was asked for in. */
  pendingFilePlace: { runtimeKey: string; directory: string } | null;
  isMobile: boolean;
  isCommandPaletteOpen: boolean;
  isHelpDialogOpen: boolean;
  isArchivePageOpen: boolean;
  isSettingsDialogOpen: boolean;
  isModelSelectorOpen: boolean;
  isTimelineDialogOpen: boolean;

  settingsPage: string;
  settingsProjectsSelectedId: string | null;
  showDeletionDialog: boolean;
  autoDeleteEnabled: boolean;
  autoDeleteAfterDays: number;
  sessionRetentionAction: 'archive' | 'delete';
  /** Global file-editor autosave. */
  autoSaveEnabled: boolean;
  fontSize: number;
  // Global draft welcome starters; null = unset (use the default built-in set).
  globalDraftStarters: DraftStarterRef[] | null;
  draftStartersVisible: boolean;
  /** Wallpaper behind the new-session screen. */
  draftWallpaper: Wallpaper;
  /** Whether the wallpaper's pattern drifts; reduced motion keeps it still regardless. */
  draftWallpaperMotion: boolean;
  /** Whether the uploaded picture shows behind the wallpaper, which then takes its colours. */
  draftWallpaperPicture: boolean;
  /** Whether the wallpaper also shows, still and faint, at the top of open sessions. */
  draftWallpaperInSessions: boolean;
  /** Version of the server's wallpaper picture; null when there is none. */
  draftWallpaperImageVersion: string | null;
  /** Whether animations hold still while the window is unfocused or hidden. */
  pauseAnimationsWhenUnfocused: boolean;
  terminalFontSize: number;
  terminalShell: TerminalShell;
  terminalLoginShells: TerminalShell[];
  editorFontSize: number;
  uiFont: UiFontOption;
  monoFont: MonoFontOption;
  padding: number;
  inputBarOffset: number;
  mobileKeyboardMode: MobileKeyboardMode;

  favoriteModels: ModelRef[];
  hiddenModels: ModelRef[];
  recentModels: ModelRef[];

  diffLayoutPreference: 'dynamic' | 'inline' | 'side-by-side';
  diffFileLayout: Record<string, 'inline' | 'side-by-side'>;
  /** Session-only override for diff line wrapping; null follows wrapLinesByDefault. */
  diffWrapLinesOverride: boolean | null;
  /** Persisted default for line wrapping in the file viewer and diffs. */
  wrapLinesByDefault: boolean;
  /**
   * Folder Add folder starts in (`~/code`, `C:\source`), or null for home. A
   * path on the server, so its UI settings own it: this holds what they last
   * said, and is not kept in this browser.
   */
  defaultProjectsDir: string | null;
  gitChangesViewMode: 'flat' | 'tree';
  /** True also renders a turn's mid-turn agent responses above its final
   *  reply; they stay in the activity rail too. False shows only the final
   *  reply outside the rail. */
  showAllAgentResponses: boolean;
  nativeNotificationsEnabled: boolean;
  notificationMode: 'always' | 'hidden-only';
  notifyOnCompletion: boolean;
  notifyOnError: boolean;
  notifyOnInputNeeded: boolean;
  // Desktop dock badge showing the count of sessions with unseen activity (macOS).
  dockBadgeEnabled: boolean;

  showTerminalQuickKeysOnDesktop: boolean;
  timeFormatPreference: TimeFormatPreference;
  weekStartPreference: 'auto' | 'sunday' | 'monday';
  sidebarViewMode: SidebarViewMode;
  sessionAutoArchiveAfterDays: number;
  sessionAutoDeleteAfterDays: number;
  expandedEditorToolbar: boolean;
  shortcutOverrides: Record<string, ShortcutCombo>;
  commandTriggers: CommandTrigger[];
  fileEditorKeymap: 'default' | 'vim';
}

const createInitialValues = (): UIValues => ({
  isSidebarOpen: true,
  sidebarWaitsForRoom: false,
  sidebarWidth: LEFT_SIDEBAR_MIN_WIDTH,
  hasManuallyResizedLeftSidebar: false,
  contextPanelByDirectory: {},
  contextRailOrder: [],
  contextRailHidden: [],
  contextEditorTreeVisible: true,
  contextEditorTreeWidth: 240,
  fileTreeReveal: null,
  gitReturnToFile: null,
  browserRoutePreference: null,
  chatLinkTarget: 'system',
  githubSelectedRepoByDirectory: {},
  isSessionDropdownOpen: false,
  pendingDiffFile: null,
  pendingDiffStaged: false,
  pendingDiffScope: null,
  pendingFileNavigation: null,
  pendingFileFocusPath: null,
  pendingFilePlace: null,
  isMobile: false,
  isCommandPaletteOpen: false,
  isHelpDialogOpen: false,
  isArchivePageOpen: false,
  isSettingsDialogOpen: false,
  isModelSelectorOpen: false,
  isTimelineDialogOpen: false,

  settingsPage: 'home',
  settingsProjectsSelectedId: null,
  showDeletionDialog: true,
  autoDeleteEnabled: false,
  autoDeleteAfterDays: 30,
  sessionRetentionAction: 'archive',
  autoSaveEnabled: true,
  fontSize: 100,
  globalDraftStarters: null,
  draftStartersVisible: true,
  draftWallpaper: DEFAULT_WALLPAPER,
  draftWallpaperMotion: true,
  draftWallpaperPicture: false,
  draftWallpaperInSessions: false,
  draftWallpaperImageVersion: null,
  pauseAnimationsWhenUnfocused: false,
  terminalFontSize: 14,
  terminalShell: 'auto',
  terminalLoginShells: [],
  editorFontSize: 13,
  uiFont: DEFAULT_UI_FONT,
  monoFont: DEFAULT_MONO_FONT,
  padding: 100,
  inputBarOffset: 0,
  mobileKeyboardMode: getStoredMobileKeyboardMode(),

  favoriteModels: [],
  hiddenModels: [],
  recentModels: [],

  diffLayoutPreference: 'inline',
  diffFileLayout: {},
  diffWrapLinesOverride: null,
  wrapLinesByDefault: true,
  defaultProjectsDir: null,
  gitChangesViewMode: 'flat',
  showAllAgentResponses: false,
  nativeNotificationsEnabled: false,
  notificationMode: 'hidden-only',
  notifyOnCompletion: true,
  notifyOnError: true,
  notifyOnInputNeeded: true,
  dockBadgeEnabled: true,

  showTerminalQuickKeysOnDesktop: false,
  timeFormatPreference: 'auto',
  weekStartPreference: 'auto',
  sidebarViewMode: DEFAULT_SIDEBAR_VIEW_MODE,
  // Off until the server's settings load; the server picks the starting values.
  sessionAutoArchiveAfterDays: 0,
  sessionAutoDeleteAfterDays: 0,
  expandedEditorToolbar: false,
  shortcutOverrides: {},
  commandTriggers: [],
  fileEditorKeymap: 'default',
});

/** Values kept in this browser between visits. An open settings dialog is left out on purpose. */
const PERSISTED_VALUES = [
  'isSidebarOpen',
  'sidebarWidth',
  'contextPanelByDirectory',
  'browserRoutePreference',
  'chatLinkTarget',
  'contextRailOrder',
  'contextRailHidden',
  'contextEditorTreeVisible',
  'contextEditorTreeWidth',
  'githubSelectedRepoByDirectory',
  'settingsPage',
  'settingsProjectsSelectedId',
  'showDeletionDialog',
  'autoDeleteEnabled',
  'autoSaveEnabled',
  'autoDeleteAfterDays',
  'sessionRetentionAction',
  'fontSize',
  'globalDraftStarters',
  'terminalFontSize',
  'terminalShell',
  'terminalLoginShells',
  'editorFontSize',
  'uiFont',
  'monoFont',
  'padding',
  'favoriteModels',
  'hiddenModels',
  'recentModels',
  'diffLayoutPreference',
  'showAllAgentResponses',
  'wrapLinesByDefault',
  'gitChangesViewMode',
  'nativeNotificationsEnabled',
  'notificationMode',
  'showTerminalQuickKeysOnDesktop',
  'dockBadgeEnabled',
  'notifyOnCompletion',
  'notifyOnError',
  'notifyOnInputNeeded',
  'timeFormatPreference',
  'weekStartPreference',
  'sidebarViewMode',
  'sessionAutoArchiveAfterDays',
  'sessionAutoDeleteAfterDays',
  'expandedEditorToolbar',
  'draftStartersVisible',
  'draftWallpaper',
  'draftWallpaperMotion',
  'draftWallpaperPicture',
  'draftWallpaperInSessions',
  'draftWallpaperImageVersion',
  'pauseAnimationsWhenUnfocused',
  'shortcutOverrides',
  'fileEditorKeymap',
] as const satisfies ReadonlyArray<keyof UIValues>;

/** Values whose setter only stores what it is given: `x` has `setX`, `isX` has `setX` too. */
const PLAIN_VALUES = [
  'browserRoutePreference',
  'chatLinkTarget',
  'isSessionDropdownOpen',
  'pendingFileNavigation',
  'pendingFileFocusPath',
  'isCommandPaletteOpen',
  'isHelpDialogOpen',
  'isArchivePageOpen',
  'isSettingsDialogOpen',
  'isModelSelectorOpen',
  'isTimelineDialogOpen',
  'settingsPage',
  'settingsProjectsSelectedId',
  'showDeletionDialog',
  'autoSaveEnabled',
  'globalDraftStarters',
  'draftStartersVisible',
  'draftWallpaperMotion',
  'draftWallpaperPicture',
  'draftWallpaperInSessions',
  'draftWallpaperImageVersion',
  'pauseAnimationsWhenUnfocused',
  'terminalShell',
  'uiFont',
  'monoFont',
  'inputBarOffset',
  'mobileKeyboardMode',
  'diffLayoutPreference',
  'gitChangesViewMode',
  'showAllAgentResponses',
  'nativeNotificationsEnabled',
  'notificationMode',
  'notifyOnCompletion',
  'notifyOnError',
  'notifyOnInputNeeded',
  'dockBadgeEnabled',
  'showTerminalQuickKeysOnDesktop',
  'timeFormatPreference',
  'weekStartPreference',
  'sidebarViewMode',
  'expandedEditorToolbar',
  'shortcutOverrides',
  'fileEditorKeymap',
] as const satisfies ReadonlyArray<keyof UIValues>;

type SetterName<Key extends string> = Key extends `is${infer Name}` ? `set${Name}` : `set${Capitalize<Key>}`;
type PlainSetters = {
  [Key in (typeof PLAIN_VALUES)[number] as SetterName<Key>]: (value: UIValues[Key]) => void;
};

interface UIActions {
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;
  setSidebarWidth: (width: number) => void;
  setContextRailOrder: (order: string[]) => void;
  setContextRailPanelHidden: (railId: string, hidden: boolean) => void;
  toggleContextEditorTree: () => void;
  setContextEditorTreeWidth: (width: number) => void;
  revealInFileTree: (path: string) => void;
  clearFileTreeReveal: () => void;
  clearGitReturnToFile: () => void;
  showAllGitChanges: () => void;
  setGitHubSelectedRepo: (directory: string, repoRef: string | null) => void;
  /**
   * Rail entry point: activates the most recent tab of the requested mode,
   * opens a fresh one when none exists, and closes the panel when that mode is
   * already showing.
   */
  openContextSurface: (directory: string, mode: ContextPanelMode) => void;
  /**
   * Rail entry point for a panel (`ext:<id>`, `plugin:<id>/<id>`): shows its
   * tab, or closes the panel when that tab is already showing (unless
   * `toggle` is false, as when the chat opens it).
   */
  openContextRailPanel: (directory: string, railId: string, label: string, options?: { toggle?: boolean }) => void;
  /** Closes a rail panel's tab in one folder (Close on a panel this session does not run). */
  closeContextRailPanel: (directory: string, railId: string) => void;
  openContextPanelTab: (directory: string, tab: ContextPanelTabDescriptor) => void;
  openContextDiff: (directory: string, filePath: string, staged?: boolean, scope?: PendingDiffScope | null) => void;
  /**
   * For an opener that has to check a file first: call this before the wait, and open only if the returned function
   * still answers true. It does not once another file was asked for, or another tab picked.
   */
  beginFileOpen: () => () => boolean;
  openContextFile: (directory: string, filePath: string) => void;
  openContextFileAtLine: (directory: string, filePath: string, line: number, column?: number) => void;
  openContextOverview: (directory: string) => void;
  openContextPreview: (directory: string, url: string) => void;
  /**
   * Shows the PiChamber browser. With a URL it opens in a new page (or the
   * active page while that is empty); `target: 'current'` loads it in the
   * active page, and `target: 'new'` without a URL adds an empty page.
   */
  openContextBrowser: (directory: string, url?: string, options?: { route?: BrowserRoute; target?: BrowserPageTarget }) => void;
  /**
   * Opens a server page for a popup the server is holding, next to the page
   * that opened it. False at the page limit.
   */
  openBrowserPopup: (directory: string, openerPageId: string, popupId: string) => boolean;
  closeBrowserPage: (directory: string, pageId: string) => void;
  activateBrowserPage: (directory: string, pageId: string) => void;
  updateBrowserPage: (directory: string, pageId: string, patch: BrowserPagePatch) => void;
  setActiveContextPanelTab: (directory: string, tabID: string) => void;
  reorderContextPanelTabs: (directory: string, activeTabID: string, overTabID: string) => void;
  closeContextPanelTab: (directory: string, tabID: string) => void;
  /** Closes the tabs of a file, or of every file in a folder, that is not there any more. */
  closeFiles: (directory: string, path: string) => void;
  /** Opens the panel at its last tab, or at Git. False when it was open already. */
  showContextPanel: (directory: string) => boolean;
  closeContextPanel: (directory: string) => void;
  toggleContextPanelExpanded: (directory: string) => void;
  setContextPanelWidth: (directory: string, width: number) => void;
  setPendingDiffFile: (filePath: string | null, staged?: boolean, scope?: PendingDiffScope | null) => void;
  setIsMobile: (isMobile: boolean) => void;
  toggleCommandPalette: () => void;
  toggleHelpDialog: () => void;
  /** Close every full-page surface. */
  closeMainSurfaces: () => void;
  setFontSize: (percent: number) => void;
  setPadding: (percent: number) => void;
  setTerminalFontSize: (size: number) => void;
  setEditorFontSize: (size: number) => void;
  setTerminalLoginShells: (shells: TerminalShell[]) => void;
  setDraftWallpaper: (value: Wallpaper) => void;
  setSessionAutoArchiveAfterDays: (value: number) => void;
  setSessionAutoDeleteAfterDays: (value: number) => void;
  toggleFavoriteModel: (providerID: string, modelID: string) => void;
  reorderFavoriteModel: (
    activeProviderID: string,
    activeModelID: string,
    overProviderID: string,
    overModelID: string,
  ) => void;
  isFavoriteModel: (providerID: string, modelID: string) => boolean;
  toggleHiddenModel: (providerID: string, modelID: string) => void;
  hideAllModels: (providerID: string, modelIDs: string[]) => void;
  showAllModels: (providerID: string) => void;
  addRecentModel: (providerID: string, modelID: string) => void;
  setDiffFileLayout: (filePath: string, mode: 'inline' | 'side-by-side') => void;
  setDiffWrapLines: (wrap: boolean) => void;
  setWrapLinesByDefault: (value: boolean) => void;
}

type UIStore = UIValues & PlainSetters & UIActions;

const directoryKey = (directory: string): string => normalizeContextPanelDirectoryKey((directory || '').trim());

const filePlace = (directory: string) => ({ runtimeKey: useFilesViewTabsStore.getState().activeRuntimeKey, directory });

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** The editor PiChamber runs in, which then opens files, changes, pages and settings itself. */
const getEditor = () => getRegisteredRuntimeAPIs()?.editor;

const lineOrColumn = (value: number | undefined): number =>
  (value !== undefined && Number.isFinite(value) ? Math.max(1, Math.trunc(value)) : 1);

const isModel = ({ providerID, modelID }: ModelRef) => (entry: ModelRef): boolean =>
  entry.providerID === providerID && entry.modelID === modelID;

/** Drops the model, or adds it first. */
const toggleModel = (models: ModelRef[], model: ModelRef): ModelRef[] => {
  const matches = isModel(model);
  return models.some(matches) ? models.filter((entry) => !matches(entry)) : [model, ...models];
};

const previewLabel = (url: string): string | null => {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.host || 'Preview' : null;
  } catch {
    return null;
  }
};

/** Scales the semantic text sizes; at 100% the stylesheet's own sizes apply. */
const applyTypography = (percent: number): void => {
  const root = document.documentElement;
  for (const [key, size] of Object.entries(SEMANTIC_TYPOGRAPHY) as Array<[SemanticTypographyKey, string]>) {
    if (percent === 100) root.style.removeProperty(getTypographyVariable(key));
    else root.style.setProperty(getTypographyVariable(key), `${parseFloat(size) * (percent / 100)}rem`);
  }
};

const LINE_HEIGHTS = { tight: 1.25, normal: 1.5, relaxed: 1.625, loose: 2 };

const applyPadding = (percent: number): void => {
  const root = document.documentElement;
  const scale = percent / 100;
  // The square root keeps the extremes looking natural; every spacing token
  // references --padding-scale.
  if (scale === 1) root.style.removeProperty('--padding-scale');
  else root.style.setProperty('--padding-scale', Math.sqrt(scale).toString());

  // Line heights follow at a fraction of the change.
  const lineHeightScale = 1 + (scale - 1) * 0.15;
  for (const [name, height] of Object.entries(LINE_HEIGHTS)) {
    if (scale === 1) root.style.removeProperty(`--line-height-${name}`);
    else root.style.setProperty(`--line-height-${name}`, (height * lineHeightScale).toFixed(3));
  }
};

const isFilledText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** Rail items that no longer exist. */
const RETIRED_RAIL_IDS = ['pr', 'diff', 'chat', 'notes'];

/**
 * Brings a saved store up to date. Values the store no longer has need nothing
 * here: they are not read, and the next save leaves them out.
 */
const migrate = (persisted: unknown, version: number): unknown => {
  if (!persisted || typeof persisted !== 'object') return persisted;
  const state = persisted as Record<string, unknown>;

  // Older versions kept the autosave switch in an entry of its own.
  if (version < 13 && typeof state.autoSaveEnabled !== 'boolean') {
    try {
      state.autoSaveEnabled = localStorage.getItem('pichamber:files:auto-save-enabled') !== 'false';
      localStorage.removeItem('pichamber:files:auto-save-enabled');
    } catch {
      // Storage is blocked; the default below applies.
    }
  }
  // 13 was the terminal's default font size before 14.
  if (version < 11 && state.terminalFontSize === 13) state.terminalFontSize = 14;

  const shortcuts = state.shortcutOverrides && typeof state.shortcutOverrides === 'object' ? state.shortcutOverrides : {};
  const railIds = (value: unknown): string[] => (Array.isArray(value) ? value.filter(isFilledText) : []);
  return {
    ...state,
    autoSaveEnabled: state.autoSaveEnabled !== false,
    wrapLinesByDefault: state.wrapLinesByDefault !== false,
    // Only an override for the visit; versions before 21 saved it.
    diffWrapLinesOverride: null,
    gitChangesViewMode: state.gitChangesViewMode === 'tree' ? 'tree' : 'flat',
    fileEditorKeymap: state.fileEditorKeymap === 'vim' ? 'vim' : 'default',
    shortcutOverrides: Object.fromEntries(Object.entries(shortcuts).filter(([, combo]) => typeof combo === 'string')),
    contextPanelByDirectory: sanitizeContextPanelByDirectory(state.contextPanelByDirectory),
    // The Agents surface became the Sub-agents plugin's panel.
    contextRailOrder: railIds(state.contextRailOrder)
      .filter((id) => !RETIRED_RAIL_IDS.includes(id))
      .map((id) => (id === LEGACY_AGENTS_MODE ? AGENTS_PANEL_RAIL_ID : id)),
    contextRailHidden: railIds(state.contextRailHidden).slice(-MAX_HIDDEN_RAIL_PANELS),
    githubSelectedRepoByDirectory: clampGitHubSelectionRoots(
      sanitizeGitHubSelectionByDirectory(state.githubSelectedRepoByDirectory),
    ),
  };
};

const createUIStore = (
  set: (partial: Partial<UIValues>) => void,
  get: () => UIStore,
): UIStore => {
  const plainSetters = Object.fromEntries(PLAIN_VALUES.map((key) => {
    const name = key.replace(/^is(?=[A-Z])/, '');
    return [`set${name[0].toUpperCase()}${name.slice(1)}`, (value: unknown) => {
      if (get()[key] !== value) set({ [key]: value });
    }];
  })) as PlainSetters;

  /** Goes up with each file asked for and each tab opened or picked; see `beginFileOpen`. */
  let fileOpenTurn = 0;

  /** Changes one folder's panel; returning the state it was given changes nothing. */
  const updatePanel = (
    directory: string,
    update: (current: ContextPanelDirectoryState) => ContextPanelDirectoryState,
  ): void => {
    const key = directoryKey(directory);
    if (!key) return;
    const byDirectory = get().contextPanelByDirectory;
    const current = touchContextPanelState(byDirectory[key]);
    const next = update(current);
    if (next !== current) set({ contextPanelByDirectory: clampContextPanelRoots({ ...byDirectory, [key]: next }) });
  };

  // Calls `set` only when the browser pages change. The persist middleware saves
  // the whole store after every `set`, even one that returns the same state, and
  // server pages report their address and title repeatedly: a page that updates
  // its URL while scrolling would otherwise save the store several times per
  // change.
  const updateBrowser = (directory: string, update: (pages: BrowserPages) => BrowserPages): void => {
    const key = directoryKey(directory);
    const byDirectory = get().contextPanelByDirectory;
    const current = byDirectory[key];
    if (!current) return;
    const next = updateBrowserTabPages(current, update);
    if (next !== current) set({ contextPanelByDirectory: { ...byDirectory, [key]: next } });
  };

  return {
    ...createInitialValues(),
    ...plainSetters,

    setSettingsDialogOpen: (open) => {
      const editor = getEditor();
      if (open && editor) editor.openSettings(get().settingsPage);
      else set({ isSettingsDialogOpen: open });
    },

    toggleSidebar: () => get().setSidebarOpen(!get().isSidebarOpen),

    setSidebarOpen: (open) => {
      const { hasManuallyResizedLeftSidebar, isSidebarOpen, sidebarWidth } = get();
      const nextWidth = open && !hasManuallyResizedLeftSidebar ? LEFT_SIDEBAR_MIN_WIDTH : sidebarWidth;
      if (isSidebarOpen !== open || sidebarWidth !== nextWidth) set({ isSidebarOpen: open, sidebarWidth: nextWidth });
    },

    setSidebarWidth: (width) => set({ sidebarWidth: width, hasManuallyResizedLeftSidebar: true }),

    setContextRailOrder: (order) => set({ contextRailOrder: [...new Set(order.filter(isFilledText))] }),

    setContextRailPanelHidden: (railId, hidden) => {
      const { closeContextRailPanel, contextPanelByDirectory, contextRailHidden } = get();
      if (contextRailHidden.includes(railId) !== hidden) {
        set({
          contextRailHidden: hidden
            ? [...contextRailHidden, railId].slice(-MAX_HIDDEN_RAIL_PANELS)
            : contextRailHidden.filter((id) => id !== railId),
        });
      }
      // An open tab keeps its rail item, so hiding closes the panel's
      // tabs; otherwise Hide would change nothing the user can see.
      if (hidden) Object.keys(contextPanelByDirectory).forEach((directory) => closeContextRailPanel(directory, railId));
    },

    toggleContextEditorTree: () => set({ contextEditorTreeVisible: !get().contextEditorTreeVisible }),

    setContextEditorTreeWidth: (width) => {
      if (Number.isFinite(width)) set({ contextEditorTreeWidth: clamp(Math.round(width), 200, 480) });
    },

    revealInFileTree: (path) => set({ fileTreeReveal: { path, nonce: (get().fileTreeReveal?.nonce ?? 0) + 1 } }),

    clearFileTreeReveal: () => set({ fileTreeReveal: null }),

    clearGitReturnToFile: () => {
      if (get().gitReturnToFile) set({ gitReturnToFile: null });
    },

    showAllGitChanges: () => {
      const current = get().gitReturnToFile;
      if (current?.focusPath) set({ gitReturnToFile: { ...current, focusPath: null } });
    },

    setGitHubSelectedRepo: (directory, repoRef) => {
      const key = directoryKey(directory);
      const { [key]: current, ...others } = get().githubSelectedRepoByDirectory;
      const next = repoRef?.trim();
      if (!key || next === '' || next === current) return;
      set({ githubSelectedRepoByDirectory: next ? clampGitHubSelectionRoots({ ...others, [key]: next }) : others });
    },

    openContextSurface: (directory, mode) => {
      const { closeContextPanel, contextPanelByDirectory, openContextPanelTab, setActiveContextPanelTab } = get();
      const panel = contextPanelByDirectory[directoryKey(directory)];
      const tabsOfMode = panel?.tabs.filter((tab) => tab.mode === mode) ?? [];
      const mostRecent = mostRecentContextPanelTab(tabsOfMode);
      if (panel?.isOpen && tabsOfMode.some((tab) => tab.id === panel.activeTabId)) {
        closeContextPanel(directory);
      } else if (mostRecent) {
        setActiveContextPanelTab(directory, mostRecent.id);
      } else if (mode !== 'preview') {
        // A preview needs a URL; the rail renders it disabled until there is
        // one. 'file' opens an empty editor whose embedded tree picks the
        // first file.
        openContextPanelTab(directory, { mode });
      }
    },

    openContextRailPanel: (directory, railId, label, options) => {
      if (!railId) return;
      const panel = get().contextPanelByDirectory[directoryKey(directory)];
      const isShowing = panel?.isOpen && panel.activeTabId === buildContextPanelTabID('extension-panel', railId);
      if (isShowing && options?.toggle !== false) get().closeContextPanel(directory);
      else get().openContextPanelTab(directory, { mode: 'extension-panel', targetPath: railId, label });
    },

    closeContextRailPanel: (directory, railId) =>
      get().closeContextPanelTab(directory, buildContextPanelTabID('extension-panel', railId)),

    openContextPanelTab: (directory, tab) => {
      fileOpenTurn += 1;
      updatePanel(directory, (panel) => upsertContextPanelTab(panel, tab));
    },

    openContextDiff: (directory, path, staged = false, scope = null) => {
      const key = directoryKey(directory);
      if (!key || !path) return;
      const editor = getEditor();
      if (editor) {
        editor.openDiff(toAbsoluteFilePath(directory, path));
        return;
      }

      // Leaving an open file for its changes: remember the way back.
      const panel = get().contextPanelByDirectory[key];
      const fromTab = panel?.isOpen ? panel.tabs.find((tab) => tab.id === panel.activeTabId) : undefined;

      get().setPendingDiffFile(path, staged, normalizePendingDiffScope(scope) ?? (staged ? 'staged' : 'working'));
      get().openContextPanelTab(key, { mode: 'git' });
      // Set after the Git panel is active, so the panel never sees the
      // record while the file is still showing (which would clear it).
      set({
        gitReturnToFile: fromTab?.mode === 'file' ? { directory: key, tabId: fromTab.id, focusPath: path } : null,
      });
    },

    beginFileOpen: () => {
      const turn = ++fileOpenTurn;
      const { activeRuntimeKey } = useFilesViewTabsStore.getState();
      return () => turn === fileOpenTurn && activeRuntimeKey === useFilesViewTabsStore.getState().activeRuntimeKey;
    },

    openContextFile: (directory, filePath) => {
      const path = normalizeContextTargetPath(filePath);
      if (!directoryKey(directory) || !path) return;
      const editor = getEditor();
      if (editor) {
        editor.openFile(path);
        return;
      }
      get().openContextPanelTab(directory, { mode: 'file', targetPath: path });
      set({ pendingFileFocusPath: path, pendingFileNavigation: null, pendingFilePlace: filePlace(directory) });
    },

    openContextFileAtLine: (directory, filePath, line, column) => {
      const path = normalizeContextTargetPath(filePath);
      if (!directoryKey(directory) || !path) return;
      const editor = getEditor();
      if (editor) {
        editor.openFile(path, lineOrColumn(line), lineOrColumn(column));
        return;
      }
      get().openContextPanelTab(directory, { mode: 'file', targetPath: path });
      set({
        pendingFileFocusPath: null,
        pendingFileNavigation: { path, line: lineOrColumn(line), column: lineOrColumn(column) },
        pendingFilePlace: filePlace(directory),
      });
    },

    openContextOverview: (directory) => get().openContextPanelTab(directory, { mode: 'context' }),

    openContextPreview: (directory, url) => {
      const targetPath = (url || '').trim();
      if (!targetPath) return;
      const editor = getEditor();
      if (editor) {
        editor.openUrl(targetPath);
        return;
      }
      get().openContextPanelTab(directory, {
        mode: 'preview',
        targetPath,
        dedupeKey: targetPath,
        label: previewLabel(targetPath),
      });
    },

    openContextBrowser: (directory, url = '', options) => {
      const targetUrl = url.trim() || null;
      const editor = getEditor();
      if (editor) {
        if (targetUrl) editor.openUrl(targetUrl);
        return;
      }
      const route = options?.route ?? null;
      const existed = get().contextPanelByDirectory[directoryKey(directory)]?.tabs.some((tab) => tab.id === BROWSER_TAB_ID);
      // A new Browser tab starts with this address as its first page.
      get().openContextPanelTab(directory, {
        mode: 'browser',
        targetPath: existed ? null : targetUrl,
        label: 'Browser',
        browserRoute: existed ? null : route,
      });
      const target = options?.target ?? (targetUrl ? 'new' : null);
      if (existed && target) updateBrowser(directory, (pages) => openBrowserPage(pages, { url: targetUrl, route, target }));
    },

    openBrowserPopup: (directory, openerPageId, popupId) => {
      let opened = false;
      updateBrowser(directory, (pages) => {
        const next = openBrowserPopup(pages, { openerPageId, popupId });
        opened = next !== null;
        return next ?? pages;
      });
      return opened;
    },

    closeBrowserPage: (directory, pageId) => updateBrowser(directory, (pages) => closeBrowserPage(pages, pageId)),

    activateBrowserPage: (directory, pageId) => updateBrowser(directory, (pages) => activateBrowserPage(pages, pageId)),

    updateBrowserPage: (directory, pageId, patch) =>
      updateBrowser(directory, (pages) => updateBrowserPage(pages, pageId, patch)),

    setActiveContextPanelTab: (directory, tabID) => updatePanel(directory, (panel) => {
      const isShowing = panel.activeTabId === tabID && panel.isOpen;
      if (isShowing || !panel.tabs.some((tab) => tab.id === tabID)) return panel;
      fileOpenTurn += 1;
      return {
        ...panel,
        isOpen: true,
        activeTabId: tabID,
        tabs: panel.tabs.map((tab) => (tab.id === tabID ? { ...tab, touchedAt: Date.now() } : tab)),
      };
    }),

    reorderContextPanelTabs: (directory, activeTabID, overTabID) =>
      updatePanel(directory, (panel) => reorderContextPanelTabs(panel, activeTabID, overTabID)),

    closeContextPanelTab: (directory, tabID) => {
      let closed: ContextPanelTab | undefined;
      updatePanel(directory, (panel) => {
        closed = panel.tabs.find((tab) => tab.id === tabID);
        return closed ? closeContextPanelTab(panel, tabID) : panel;
      });
      // Keep the editor's own open-file state in sync so a reopened
      // editor surface does not resurrect the closed file.
      if (closed?.mode === 'file' && closed.targetPath) {
        useFilesViewTabsStore.getState().removeOpenPath(directoryKey(directory), closed.targetPath);
      }
    },

    closeFiles: (directory, path) => {
      updatePanel(directory, (panel) => {
        const isFile = (tab: ContextPanelTab) => tab.mode === 'file';
        const closed = panel.tabs.filter((tab) => isFile(tab) && isFilePathWithinDirectory(tab.targetPath, path));
        const showsFiles = panel.isOpen && panel.tabs.some((tab) => isFile(tab) && tab.id === panel.activeTabId);
        const next = closed.reduce((rest, tab) => closeContextPanelTab(rest, tab.id), panel);
        // The panel was not closed by the user, so without a file it shows the tree.
        return showsFiles && !next.tabs.some(isFile) ? upsertContextPanelTab(next, { mode: 'file' }) : next;
      });
      useFilesViewTabsStore.getState().removeOpenPathsByPrefix(directoryKey(directory), path);
    },

    showContextPanel: (directory) => {
      const panel = get().contextPanelByDirectory[directoryKey(directory)];
      if (panel?.isOpen) return false;
      if (panel?.activeTabId) get().setActiveContextPanelTab(directory, panel.activeTabId);
      else get().openContextSurface(directory, 'git');
      return true;
    },

    closeContextPanel: (directory) =>
      updatePanel(directory, (panel) => (panel.isOpen ? { ...panel, isOpen: false } : panel)),

    toggleContextPanelExpanded: (directory) =>
      updatePanel(directory, (panel) => ({ ...panel, expanded: !panel.expanded })),

    setContextPanelWidth: (directory, width) =>
      updatePanel(directory, (panel) => ({ ...panel, width: clampContextPanelWidth(width) })),

    setPendingDiffFile: (filePath, staged = false, scope = null) => set({
      pendingDiffFile: filePath,
      pendingDiffStaged: filePath ? staged : false,
      pendingDiffScope: filePath ? scope : null,
    }),

    setIsMobile: (isMobile) => set({ isMobile }),

    toggleCommandPalette: () => set({ isCommandPaletteOpen: !get().isCommandPaletteOpen }),

    toggleHelpDialog: () => set({ isHelpDialogOpen: !get().isHelpDialogOpen }),

    closeMainSurfaces: () => get().setArchivePageOpen(false),

    setFontSize: (percent) => {
      set({ fontSize: clamp(percent, 50, 200) });
      applyTypography(get().fontSize);
    },

    setPadding: (percent) => {
      set({ padding: clamp(percent, 50, 200) });
      applyPadding(get().padding);
    },

    setTerminalFontSize: (size) => set({ terminalFontSize: clamp(Math.round(size), 9, 52) }),

    setEditorFontSize: (size) => set({ editorFontSize: clamp(Math.round(size), 9, 32) }),

    setTerminalLoginShells: (shells) => set({ terminalLoginShells: [...new Set(shells)] }),

    setDraftWallpaper: (value) => {
      if (isWallpaper(value)) set({ draftWallpaper: value });
    },

    setSessionAutoArchiveAfterDays: (value) => {
      if (isSessionRetentionDaysSetting(value)) set({ sessionAutoArchiveAfterDays: value });
    },

    setSessionAutoDeleteAfterDays: (value) => {
      if (isSessionRetentionDaysSetting(value)) set({ sessionAutoDeleteAfterDays: value });
    },

    toggleFavoriteModel: (providerID, modelID) =>
      set({ favoriteModels: toggleModel(get().favoriteModels, { providerID, modelID }) }),

    reorderFavoriteModel: (activeProviderID, activeModelID, overProviderID, overModelID) => {
      const { favoriteModels } = get();
      const moved = favoriteModels.find(isModel({ providerID: activeProviderID, modelID: activeModelID }));
      const newIndex = favoriteModels.findIndex(isModel({ providerID: overProviderID, modelID: overModelID }));
      if (!moved || newIndex === -1 || favoriteModels[newIndex] === moved) return;
      const next = favoriteModels.filter((model) => model !== moved);
      next.splice(newIndex, 0, moved);
      set({ favoriteModels: next });
    },

    isFavoriteModel: (providerID, modelID) => get().favoriteModels.some(isModel({ providerID, modelID })),

    toggleHiddenModel: (providerID, modelID) =>
      set({ hiddenModels: toggleModel(get().hiddenModels, { providerID, modelID }) }),

    hideAllModels: (providerID, modelIDs) => set({
      hiddenModels: [
        ...[...new Set(modelIDs.filter(Boolean))].map((modelID) => ({ providerID, modelID })),
        ...get().hiddenModels.filter((model) => model.providerID !== providerID),
      ],
    }),

    showAllModels: (providerID) =>
      set({ hiddenModels: get().hiddenModels.filter((model) => model.providerID !== providerID) }),

    addRecentModel: (providerID, modelID) => {
      const isSame = isModel({ providerID, modelID });
      const others = get().recentModels.filter((model) => !isSame(model));
      set({ recentModels: [{ providerID, modelID }, ...others].slice(0, 5) });
    },

    setDiffFileLayout: (filePath, mode) => set({ diffFileLayout: { ...get().diffFileLayout, [filePath]: mode } }),

    setDiffWrapLines: (wrap) => set({ diffWrapLinesOverride: wrap }),

    setWrapLinesByDefault: (value) => set({ wrapLinesByDefault: value, diffWrapLinesOverride: null }),
  };
};

export const useUIStore = create<UIStore>()(
  devtools(
    persist((set, get) => createUIStore(set, get), {
      name: 'ui-store',
      storage: createDeferredSafeJSONStorage(),
      version: 22,
      migrate,
      // A saved size that matches the server's settings goes through no setter,
      // so the page has to be drawn with it here.
      onRehydrateStorage: () => (state) => {
        if (!state || typeof document === 'undefined') return;
        applyTypography(state.fontSize);
        applyPadding(state.padding);
      },
      partialize: (state) => Object.fromEntries(PERSISTED_VALUES.map((key) => [
        key,
        key === 'isSidebarOpen' ? state.isSidebarOpen || state.sidebarWaitsForRoom : state[key],
      ])),
    }),
    { name: 'ui-store' },
  ),
);
