import { create } from 'zustand';
import { devtools, persist } from 'zustand/middleware';
import type { SidebarSection } from '@/constants/sidebar';
import { createDeferredSafeJSONStorage } from './utils/safeStorage';
import { SEMANTIC_TYPOGRAPHY, getTypographyVariable, type SemanticTypographyKey } from '@/lib/typography';
import type { ShortcutCombo } from '@/lib/shortcuts';
import type { CommandTrigger } from '@/lib/pi/command-triggers';
import type { DraftStarterRef } from '@/lib/draftStarters';
import { DEFAULT_MONO_FONT, DEFAULT_UI_FONT, type MonoFontOption, type UiFontOption } from '@/lib/fontOptions';
import { getStoredMobileKeyboardMode, type MobileKeyboardMode } from '@/lib/mobileKeyboardMode';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { normalizeDirectoryPathKey } from '@/lib/directoryPathKey';
import type { TerminalShell } from '@/lib/api/types';
import { DEFAULT_SIDEBAR_VIEW_MODE, type SidebarViewMode } from '@/lib/sidebarViewMode';
import { DEFAULT_WALLPAPER, isWallpaper, type Wallpaper } from '@/lib/wallpaper';
import { isSessionRetentionDaysSetting } from '@/lib/sessionRetention';
import { useFilesViewTabsStore } from './useFilesViewTabsStore';
import {
  type MainTab,
  type PendingDiffScope,
  type ContextPanelMode,
  type ContextPanelTab,
  type ContextPanelTabDescriptor,
  type ContextPanelDirectoryState,
  type BrowserRoute,
  normalizeBrowserRoute,
  normalizeContextPanelDirectoryKey,
  clampContextPanelWidth,
  normalizeContextTargetPath,
  normalizePendingDiffScope,
  touchContextPanelState,
  upsertContextPanelTab,
  closeContextPanelTab,
  reorderContextPanelTabs,
  setContextPanelTabTargetPath,
  sanitizeContextPanelByDirectory,
  clampContextPanelRoots,
  BROWSER_TAB_DEDUPE_KEY,
  BROWSER_TAB_ID,
  updateBrowserTabPages,
  buildContextPanelTabID,
  AGENTS_PANEL_RAIL_ID,
  LEGACY_AGENTS_MODE,
} from './ui/contextPanel';
import {
  activateBrowserPage,
  closeBrowserPage as closeBrowserPageState,
  openBrowserPage,
  openBrowserPopup as openBrowserPopupState,
  updateBrowserPage as updateBrowserPageState,
  type BrowserPagePatch,
  type BrowserPages,
  type BrowserPageTarget,
} from './ui/browserPages';
import {
  sanitizeGitHubSelectionByDirectory,
  clampGitHubSelectionRoots,
  GITHUB_SELECTION_MAX_ROOTS,
} from './ui/githubSelection';

export type {
  MainTab,
  PendingDiffScope,
  ContextPanelMode,
  ContextPanelTab,
  ContextPanelTabDescriptor,
  ContextPanelDirectoryState,
};
export { normalizeContextPanelDirectoryKey };

type SessionRetentionAction = 'archive' | 'delete';
export type ChatLinkTarget = 'system' | 'pichamber';
export type TimeFormatPreference = 'auto' | '12h' | '24h';
type WeekStartPreference = 'auto' | 'sunday' | 'monday';
type FileEditorKeymap = 'default' | 'vim';

function normalizeFileEditorKeymap(value: unknown): FileEditorKeymap {
  return value === 'vim' ? 'vim' : 'default';
}

type PendingFileNavigation = {
  path: string;
  line: number;
  column: number;
};

type MainTabGuard = (nextTab: MainTab) => boolean;
type EventStreamStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'paused'
  | 'offline'
  | 'error';

const LEFT_SIDEBAR_MIN_WIDTH = 280;
const activeMainTabByRuntime = new Map<string, MainTab>();

const runtimeMemoryKey = (value?: string | null): string => {
  const key = (value ?? getRuntimeKey()).trim();
  return key || 'default';
};

interface UIStore {

  theme: 'light' | 'dark' | 'system';
  isSidebarOpen: boolean;
  sidebarWidth: number;
  hasManuallyResizedLeftSidebar: boolean;
  contextPanelByDirectory: Record<string, ContextPanelDirectoryState>;
  contextRailOrder: string[];
  /** Panel rail ids the user hid from the rail; the Extensions panel still lists them. */
  contextRailHidden: string[];
  contextEditorTreeVisible: boolean;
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
  clearGitReturnToFile: () => void;
  showAllGitChanges: () => void;
  contextEditorTreeWidth: number;
  /** Persisted per-directory `host/owner/repo` pick for the GitHub surfaces. */
  githubSelectedRepoByDirectory: Record<string, string>;
  isSessionSwitcherOpen: boolean;
  isSessionDropdownOpen: boolean;
  activeMainTab: MainTab;
  mainTabGuard: MainTabGuard | null;
  sidebarOpenBeforeFullscreenTab: boolean | null;
  pendingDiffFile: string | null;
  pendingDiffStaged: boolean;
  pendingDiffScope: PendingDiffScope | null;
  pendingDiagramFile: string | null;
  pendingFileNavigation: PendingFileNavigation | null;
  pendingFileFocusPath: string | null;
  isMobile: boolean;
  isCommandPaletteOpen: boolean;
  isHelpDialogOpen: boolean;
  isSessionCreateDialogOpen: boolean;
  isArchivePageOpen: boolean;
  isSettingsDialogOpen: boolean;
  isModelSelectorOpen: boolean;
  sidebarSection: SidebarSection;

  // Settings IA (new shell)
  settingsPage: string;
  settingsHasOpenedOnce: boolean;
  settingsProjectsSelectedId: string | null;
  settingsRemoteInstancesSelectedId: string | null;
  eventStreamStatus: EventStreamStatus;
  eventStreamHint: string | null;
  showDeletionDialog: boolean;
  autoDeleteEnabled: boolean;
  /** Global file-editor autosave. Default true for backward compatibility. */
  autoSaveEnabled: boolean;
  autoDeleteAfterDays: number;
  sessionRetentionAction: SessionRetentionAction;
  autoDeleteLastRunAt: number | null;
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
  terminalFontSize: number;
  terminalShell: TerminalShell;
  terminalLoginShells: TerminalShell[];
  editorFontSize: number;
  uiFont: UiFontOption;
  monoFont: MonoFontOption;
  padding: number;
  cornerRadius: number;
  inputBarOffset: number;
  mobileKeyboardMode: MobileKeyboardMode;

  favoriteModels: Array<{ providerID: string; modelID: string }>;
  hiddenModels: Array<{ providerID: string; modelID: string }>;
  collapsedModelProviders: string[];
  recentModels: Array<{ providerID: string; modelID: string }>;
  recentAgents: string[];
  recentEfforts: Record<string, string[]>;

  diffLayoutPreference: 'dynamic' | 'inline' | 'side-by-side';
  /** True also renders a turn's mid-turn agent responses above its final
   *  reply; they stay in the activity rail too. False shows only the final
   *  reply outside the rail. */
  showAllAgentResponses: boolean;
  diffFileLayout: Record<string, 'inline' | 'side-by-side'>;
  /** Session-only override for diff line wrapping; null follows wrapLinesByDefault. */
  diffWrapLinesOverride: boolean | null;
  /** Persisted default for line wrapping in the file viewer and diffs. */
  wrapLinesByDefault: boolean;
  /** Optional per-runtime parent folder (e.g. `C:\source` or `~/code`) for Add folder and Command Palette. */
  defaultProjectsDirByRuntime: Record<string, string>;
  gitChangesViewMode: 'flat' | 'tree';
  isTimelineDialogOpen: boolean;
  isPromptNavigatorPanelOpen: boolean;
  isImagePreviewOpen: boolean;
  nativeNotificationsEnabled: boolean;
  notificationMode: 'always' | 'hidden-only';
  // Desktop dock badge showing the count of sessions with unseen activity (macOS).
  dockBadgeEnabled: boolean;

  // Event toggles (which events trigger notifications)
  notifyOnCompletion: boolean;
  notifyOnError: boolean;
  notifyOnInputNeeded: boolean;

  // Summarization settings
  summarizeLastMessage: boolean;
  summaryThreshold: number;   // chars — messages longer than this get summarized
  summaryLength: number;      // chars — target length for summary
  maxLastMessageLength: number; // chars — truncate {last_message} when summarization is off

  showTerminalQuickKeysOnDesktop: boolean;
  timeFormatPreference: TimeFormatPreference;
  weekStartPreference: WeekStartPreference;
  sidebarViewMode: SidebarViewMode;
  sessionAutoArchiveAfterDays: number;
  sessionAutoDeleteAfterDays: number;
  expandedEditorToolbar: boolean;
  isExpandedInput: boolean;
  shortcutOverrides: Record<string, ShortcutCombo>;
  commandTriggers: CommandTrigger[];
  fileEditorKeymap: FileEditorKeymap;

  setTheme: (theme: 'light' | 'dark' | 'system') => void;
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;
  setSidebarWidth: (width: number) => void;
  setContextRailOrder: (order: string[]) => void;
  setContextRailPanelHidden: (railId: string, hidden: boolean) => void;
  toggleContextEditorTree: () => void;
  revealInFileTree: (path: string) => void;
  clearFileTreeReveal: () => void;
  setContextEditorTreeWidth: (width: number) => void;
  setGitHubSelectedRepo: (directory: string, repoRef: string | null) => void;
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
  setBrowserRoutePreference: (route: BrowserRoute) => void;
  // Desktop app only: the last route picked for a browser page; new pages
  // start with it. null means the runtime default (see resolveBrowserRoute).
  browserRoutePreference: BrowserRoute | null;
  // Where a plain click on a web link in chat opens. Modifier and middle
  // clicks always use the system browser.
  chatLinkTarget: ChatLinkTarget;
  setChatLinkTarget: (target: ChatLinkTarget) => void;
  setContextPanelTabTargetPath: (directory: string, tabID: string, targetPath: string) => void;
  setActiveContextPanelTab: (directory: string, tabID: string) => void;
  reorderContextPanelTabs: (directory: string, activeTabID: string, overTabID: string) => void;
  closeContextPanelTab: (directory: string, tabID: string) => void;
  closeContextPanel: (directory: string) => void;
  toggleContextPanelExpanded: (directory: string) => void;
  setContextPanelWidth: (directory: string, width: number) => void;
  setSessionSwitcherOpen: (open: boolean) => void;
  setSessionDropdownOpen: (open: boolean) => void;
  setActiveMainTab: (tab: MainTab) => void;
  prepareForRuntimeSwitch: (runtimeKey?: string | null) => void;
  restoreForRuntimeSwitch: (runtimeKey?: string | null) => void;
  setMainTabGuard: (guard: MainTabGuard | null) => void;
  setPendingDiffFile: (filePath: string | null, staged?: boolean, scope?: PendingDiffScope | null) => void;
  setPendingDiagramFile: (filePath: string | null) => void;
  setPendingFileNavigation: (navigation: PendingFileNavigation | null) => void;
  setPendingFileFocusPath: (path: string | null) => void;
  navigateToDiff: (filePath: string, staged?: boolean, scope?: PendingDiffScope | null) => void;
  consumePendingDiffFile: () => string | null;
  navigateToDiagram: (filePath: string) => void;
  consumePendingDiagramFile: () => string | null;
  setIsMobile: (isMobile: boolean) => void;
  toggleCommandPalette: () => void;
  setCommandPaletteOpen: (open: boolean) => void;
  toggleHelpDialog: () => void;
  setHelpDialogOpen: (open: boolean) => void;
  setSessionCreateDialogOpen: (open: boolean) => void;
  setArchivePageOpen: (open: boolean) => void;
  /** Close every full-page surface. */
  closeMainSurfaces: () => void;
  setSettingsDialogOpen: (open: boolean) => void;
  setModelSelectorOpen: (open: boolean) => void;
  applyTheme: () => void;
  setSidebarSection: (section: SidebarSection) => void;
  setSettingsPage: (slug: string) => void;
  setSettingsProjectsSelectedId: (projectId: string | null) => void;
  setSettingsRemoteInstancesSelectedId: (instanceId: string | null) => void;
  setEventStreamStatus: (status: EventStreamStatus, hint?: string | null) => void;
  setShowDeletionDialog: (value: boolean) => void;
  setAutoDeleteEnabled: (value: boolean) => void;
  setAutoSaveEnabled: (value: boolean) => void;
  setAutoDeleteAfterDays: (days: number) => void;
  setSessionRetentionAction: (value: SessionRetentionAction) => void;
  setAutoDeleteLastRunAt: (timestamp: number | null) => void;
  setFontSize: (size: number) => void;
  setGlobalDraftStarters: (refs: DraftStarterRef[]) => void;
  setDraftStartersVisible: (value: boolean) => void;
  setDraftWallpaper: (value: Wallpaper) => void;
  setDraftWallpaperMotion: (value: boolean) => void;
  setDraftWallpaperPicture: (value: boolean) => void;
  setDraftWallpaperInSessions: (value: boolean) => void;
  setDraftWallpaperImageVersion: (value: string | null) => void;
  setTerminalFontSize: (size: number) => void;
  setTerminalShell: (shell: TerminalShell) => void;
  setTerminalLoginShells: (shells: TerminalShell[]) => void;
  setEditorFontSize: (size: number) => void;
  setUiFont: (font: UiFontOption) => void;
  setMonoFont: (font: MonoFontOption) => void;
  setPadding: (size: number) => void;
  setCornerRadius: (radius: number) => void;
  setInputBarOffset: (offset: number) => void;
  setMobileKeyboardMode: (mode: MobileKeyboardMode) => void;
  applyTypography: () => void;
  applyPadding: () => void;
  toggleFavoriteModel: (providerID: string, modelID: string) => void;
  reorderFavoriteModel: (
    activeProviderID: string,
    activeModelID: string,
    overProviderID: string,
    overModelID: string,
  ) => void;
  toggleHiddenModel: (providerID: string, modelID: string) => void;
  isHiddenModel: (providerID: string, modelID: string) => boolean;
  hideAllModels: (providerID: string, modelIDs: string[]) => void;
  showAllModels: (providerID: string) => void;
  toggleModelProviderCollapsed: (providerID: string) => void;
  setModelProvidersCollapsed: (providerIDs: string[], collapsed: boolean) => void;
  isFavoriteModel: (providerID: string, modelID: string) => boolean;
  addRecentModel: (providerID: string, modelID: string) => void;
  addRecentAgent: (agentName: string) => void;
  addRecentEffort: (providerID: string, modelID: string, variant: string | undefined) => void;
  setDiffLayoutPreference: (mode: 'dynamic' | 'inline' | 'side-by-side') => void;
  setShowAllAgentResponses: (value: boolean) => void;
  setDiffFileLayout: (filePath: string, mode: 'inline' | 'side-by-side') => void;
  setDiffWrapLines: (wrap: boolean) => void;
  setWrapLinesByDefault: (value: boolean) => void;
  setDefaultProjectsDir: (value: string | null, runtimeKey?: string) => void;
  getDefaultProjectsDir: (runtimeKey?: string) => string | null;
  setGitChangesViewMode: (mode: 'flat' | 'tree') => void;
  setTimelineDialogOpen: (open: boolean) => void;
  setPromptNavigatorPanelOpen: (open: boolean) => void;
  togglePromptNavigatorPanel: () => void;
  setImagePreviewOpen: (open: boolean) => void;
  setNativeNotificationsEnabled: (value: boolean) => void;
  setNotificationMode: (mode: 'always' | 'hidden-only') => void;
  setShowTerminalQuickKeysOnDesktop: (value: boolean) => void;
  setDockBadgeEnabled: (value: boolean) => void;
  setNotifyOnCompletion: (value: boolean) => void;
  setNotifyOnError: (value: boolean) => void;
  setNotifyOnInputNeeded: (value: boolean) => void;
  setSummarizeLastMessage: (value: boolean) => void;
  setSummaryThreshold: (value: number) => void;
  setSummaryLength: (value: number) => void;
  setMaxLastMessageLength: (value: number) => void;
  setTimeFormatPreference: (value: TimeFormatPreference) => void;
  setWeekStartPreference: (value: WeekStartPreference) => void;
  setSidebarViewMode: (value: SidebarViewMode) => void;
  setSessionAutoArchiveAfterDays: (value: number) => void;
  setSessionAutoDeleteAfterDays: (value: number) => void;
  setExpandedEditorToolbar: (value: boolean) => void;
  viewPagerPage: 'left' | 'center' | 'right';
  setViewPagerPage: (page: 'left' | 'center' | 'right') => void;
  toggleExpandedInput: () => void;
  setExpandedInput: (value: boolean) => void;
  setShortcutOverride: (actionId: string, combo: ShortcutCombo) => void;
  clearShortcutOverride: (actionId: string) => void;
  resetAllShortcutOverrides: () => void;
  setFileEditorKeymap: (value: FileEditorKeymap) => void;
}


// Calls `set` only when the browser pages change. The persist middleware saves
// the whole store after every `set`, even one that returns the same state, and
// server pages report their address and title repeatedly: a page that updates
// its URL while scrolling would otherwise save the store several times per
// change.
const setBrowserTab = (
  set: (partial: Partial<UIStore>) => void,
  get: () => UIStore,
  directory: string,
  update: (pages: BrowserPages) => BrowserPages,
): void => {
  const state = get();
  const current = state.contextPanelByDirectory[directory];
  if (!current) return;
  const next = updateBrowserTabPages(current, update);
  if (next === current) return;
  set({ contextPanelByDirectory: { ...state.contextPanelByDirectory, [directory]: next } });
};

export const useUIStore = create<UIStore>()(
  devtools(
    persist(
      (set, get) => ({

        theme: 'system',
        isSidebarOpen: true,
        sidebarWidth: LEFT_SIDEBAR_MIN_WIDTH,
        hasManuallyResizedLeftSidebar: false,
        contextPanelByDirectory: {},
        browserRoutePreference: null,
        chatLinkTarget: 'system',
        contextRailOrder: [],
        contextRailHidden: [],
        contextEditorTreeVisible: true,
        fileTreeReveal: null,
        gitReturnToFile: null,
        contextEditorTreeWidth: 240,
        githubSelectedRepoByDirectory: {},
        isSessionSwitcherOpen: false,
        isSessionDropdownOpen: false,
        activeMainTab: 'chat',
        mainTabGuard: null,
        sidebarOpenBeforeFullscreenTab: null,
        pendingDiffFile: null,
        pendingDiffStaged: false,
        pendingDiffScope: null,
        pendingDiagramFile: null,
        pendingFileNavigation: null,
        pendingFileFocusPath: null,
        isMobile: false,
        isCommandPaletteOpen: false,
        isHelpDialogOpen: false,
        isSessionCreateDialogOpen: false,
        isArchivePageOpen: false,
        isSettingsDialogOpen: false,
        isModelSelectorOpen: false,
        sidebarSection: 'sessions',
        settingsPage: 'home',
        settingsHasOpenedOnce: false,
        settingsProjectsSelectedId: null,
        settingsRemoteInstancesSelectedId: null,
        eventStreamStatus: 'idle',
        eventStreamHint: null,
        showDeletionDialog: true,
        autoDeleteEnabled: false,
        autoSaveEnabled: true,
        autoDeleteAfterDays: 30,
        sessionRetentionAction: 'archive',
        autoDeleteLastRunAt: null,
        fontSize: 100,
        globalDraftStarters: null,
        terminalFontSize: 14,
        terminalShell: 'auto',
        terminalLoginShells: [],
        editorFontSize: 13,
        uiFont: DEFAULT_UI_FONT,
        monoFont: DEFAULT_MONO_FONT,
        padding: 100,
        cornerRadius: 18,
        inputBarOffset: 0,
        mobileKeyboardMode: getStoredMobileKeyboardMode(),
        favoriteModels: [],
        hiddenModels: [],
        collapsedModelProviders: [],
        recentModels: [],
        recentAgents: [],
        recentEfforts: {},
        diffLayoutPreference: 'inline',
        showAllAgentResponses: false,
        diffFileLayout: {},
        diffWrapLinesOverride: null,
        wrapLinesByDefault: true,
        defaultProjectsDirByRuntime: {},
        gitChangesViewMode: 'flat',
        isTimelineDialogOpen: false,
        isPromptNavigatorPanelOpen: false,
        isImagePreviewOpen: false,
        nativeNotificationsEnabled: false,
        notificationMode: 'hidden-only',
        dockBadgeEnabled: true,

        // Event toggles (which events trigger notifications)
        notifyOnCompletion: true,
        notifyOnError: true,
        notifyOnInputNeeded: true,

        // Summarization settings
        summarizeLastMessage: false,
        summaryThreshold: 200,
        summaryLength: 100,
        maxLastMessageLength: 250,

        showTerminalQuickKeysOnDesktop: false,
        timeFormatPreference: 'auto',
        weekStartPreference: 'auto',
        sidebarViewMode: DEFAULT_SIDEBAR_VIEW_MODE,
        // Off until the server's settings load; the server picks the starting values.
        sessionAutoArchiveAfterDays: 0,
        sessionAutoDeleteAfterDays: 0,
        expandedEditorToolbar: false,
        draftStartersVisible: true,
        draftWallpaper: DEFAULT_WALLPAPER,
        draftWallpaperMotion: true,
        draftWallpaperPicture: false,
        draftWallpaperInSessions: false,
        draftWallpaperImageVersion: null,
        isExpandedInput: false,
        shortcutOverrides: {},
        commandTriggers: [],
        fileEditorKeymap: 'default',

        setTheme: (theme) => {
          set({ theme });
          get().applyTheme();
        },

        toggleSidebar: () => {
          set((state) => {
            const newOpen = !state.isSidebarOpen;

            if (newOpen && !state.hasManuallyResizedLeftSidebar) {
              return {
                isSidebarOpen: newOpen,
                sidebarWidth: LEFT_SIDEBAR_MIN_WIDTH,
              };
            }
            return { isSidebarOpen: newOpen };
          });
        },

        setSidebarOpen: (open) => {
          set((state) => {
            if (state.isSidebarOpen === open) {
              if (!open) {
                return state;
              }
              if (!state.hasManuallyResizedLeftSidebar && state.sidebarWidth !== LEFT_SIDEBAR_MIN_WIDTH) {
                return {
                  isSidebarOpen: open,
                  sidebarWidth: LEFT_SIDEBAR_MIN_WIDTH,
                };
              }
              return state;
            }
            if (open && !state.hasManuallyResizedLeftSidebar) {
              return {
                isSidebarOpen: open,
                sidebarWidth: LEFT_SIDEBAR_MIN_WIDTH,
              };
            }
            return { isSidebarOpen: open };
          });
        },

        setSidebarWidth: (width) => {
          set({ sidebarWidth: width, hasManuallyResizedLeftSidebar: true });
        },

        setContextRailOrder: (order) => {
          const sanitized = Array.isArray(order)
            ? order.filter((id, index) => typeof id === 'string' && id.trim() !== '' && order.indexOf(id) === index)
            : [];
          set({ contextRailOrder: sanitized });
        },

        setContextRailPanelHidden: (railId, hidden) => {
          set((state) => {
            const has = state.contextRailHidden.includes(railId);
            if (has === hidden) return state;
            return {
              contextRailHidden: hidden
                ? [...state.contextRailHidden, railId].slice(-200)
                : state.contextRailHidden.filter((id) => id !== railId),
            };
          });
          if (!hidden) return;
          // An open tab keeps its rail item, so hiding closes the panel's
          // tabs; otherwise Hide would change nothing the user can see.
          const tabId = buildContextPanelTabID('extension-panel', railId);
          for (const [directory, panelState] of Object.entries(get().contextPanelByDirectory)) {
            if (panelState?.tabs.some((tab) => tab.id === tabId)) get().closeContextPanelTab(directory, tabId);
          }
        },

        toggleContextEditorTree: () => {
          set((state) => ({ contextEditorTreeVisible: !state.contextEditorTreeVisible }));
        },
        revealInFileTree: (path) => {
          set((state) => ({ fileTreeReveal: { path, nonce: (state.fileTreeReveal?.nonce ?? 0) + 1 } }));
        },
        clearGitReturnToFile: () => {
          if (get().gitReturnToFile) set({ gitReturnToFile: null });
        },
        showAllGitChanges: () => {
          const current = get().gitReturnToFile;
          if (current?.focusPath) set({ gitReturnToFile: { ...current, focusPath: null } });
        },
        clearFileTreeReveal: () => {
          set({ fileTreeReveal: null });
        },

        setContextEditorTreeWidth: (width) => {
          if (!Number.isFinite(width)) {
            return;
          }
          set({ contextEditorTreeWidth: Math.min(480, Math.max(200, Math.round(width))) });
        },

        setGitHubSelectedRepo: (directory, repoRef) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          if (!normalizedDirectory) return;
          set((state) => {
            if (repoRef == null) {
              if (!(normalizedDirectory in state.githubSelectedRepoByDirectory)) return state;
              const next = { ...state.githubSelectedRepoByDirectory };
              delete next[normalizedDirectory];
              return { githubSelectedRepoByDirectory: next };
            }
            const trimmed = repoRef.trim();
            if (!trimmed || state.githubSelectedRepoByDirectory[normalizedDirectory] === trimmed) return state;
            return {
              githubSelectedRepoByDirectory: clampGitHubSelectionRoots(
                { ...state.githubSelectedRepoByDirectory, [normalizedDirectory]: trimmed },
                GITHUB_SELECTION_MAX_ROOTS,
              ),
            };
          });
        },

        // Rail entry point: activates the most recent tab of the requested
        // mode, opens a fresh singleton tab when none exists, and toggles the
        // panel closed when the requested mode is already active and visible.
        openContextSurface: (directory, mode) => {
          const requestedMode = mode === 'diff' ? 'git' : mode;
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          if (!normalizedDirectory) {
            return;
          }

          const state = get();
          const panelState = state.contextPanelByDirectory[normalizedDirectory];
          const tabs = panelState?.tabs ?? [];
          const activeTab = tabs.find((tab) => tab.id === panelState?.activeTabId) ?? null;

          if (panelState?.isOpen && activeTab?.mode === requestedMode) {
            state.closeContextPanel(normalizedDirectory);
            return;
          }

          const tabsOfMode = tabs.filter((tab) => tab.mode === requestedMode);
          if (tabsOfMode.length > 0) {
            // `>=` so equal timestamps (same-millisecond opens) resolve to the
            // later tab in insertion order.
            const mostRecent = tabsOfMode.reduce((best, tab) => (tab.touchedAt >= best.touchedAt ? tab : best));
            state.setActiveContextPanelTab(normalizedDirectory, mostRecent.id);
            return;
          }

          // Content-driven modes need a payload (a preview URL or session);
          // the rail renders them disabled until content exists. 'file' opens
          // an empty editor whose embedded tree picks the first file.
          if (requestedMode === 'preview') {
            return;
          }

          state.openContextPanelTab(normalizedDirectory, { mode: requestedMode });
        },

        openContextRailPanel: (directory, railId, label, options) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          if (!normalizedDirectory || !railId) return;
          const state = get();
          const panelState = state.contextPanelByDirectory[normalizedDirectory];
          const tabId = buildContextPanelTabID('extension-panel', railId);
          if (options?.toggle !== false && panelState?.isOpen && panelState.activeTabId === tabId) {
            state.closeContextPanel(normalizedDirectory);
            return;
          }
          state.openContextPanelTab(normalizedDirectory, { mode: 'extension-panel', targetPath: railId, label });
        },

        closeContextRailPanel: (directory, railId) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          if (!normalizedDirectory || !railId) return;
          const tabId = buildContextPanelTabID('extension-panel', railId);
          if (get().contextPanelByDirectory[normalizedDirectory]?.tabs.some((tab) => tab.id === tabId)) {
            get().closeContextPanelTab(normalizedDirectory, tabId);
          }
        },

        openContextPanelTab: (directory, tab) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          if (!normalizedDirectory) {
            return;
          }

          set((state) => {
            const prev = state.contextPanelByDirectory[normalizedDirectory];
            const current = touchContextPanelState(prev);
            const byDirectory = {
              ...state.contextPanelByDirectory,
              [normalizedDirectory]: upsertContextPanelTab(current, tab),
            };

            return { contextPanelByDirectory: clampContextPanelRoots(byDirectory, 20) };
          });
        },

        openContextDiff: (directory, filePath, staged = false, scope = null) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          const normalizedFilePath = (filePath || '').trim();
          if (!normalizedDirectory || !normalizedFilePath) {
            return;
          }

          const diffScope = normalizePendingDiffScope(scope) ?? (staged ? 'staged' : 'working');

          // Leaving an open file for its changes: remember the way back.
          const panelState = get().contextPanelByDirectory[normalizedDirectory];
          const fromTab = panelState?.isOpen
            ? panelState.tabs.find((tab) => tab.id === panelState.activeTabId)
            : undefined;

          get().setPendingDiffFile(normalizedFilePath, staged, diffScope);
          get().openContextPanelTab(normalizedDirectory, { mode: 'git' });
          // Set after the Git panel is active, so the panel never sees the
          // record while the file is still showing (which would clear it).
          set({
            gitReturnToFile: fromTab?.mode === 'file'
              ? { directory: normalizedDirectory, tabId: fromTab.id, focusPath: normalizedFilePath }
              : null,
          });
        },

        openContextFile: (directory, filePath) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          const normalizedFilePath = normalizeContextTargetPath(filePath);
          if (!normalizedDirectory || !normalizedFilePath) {
            return;
          }

          get().openContextPanelTab(normalizedDirectory, { mode: 'file', targetPath: normalizedFilePath });
          get().setPendingFileFocusPath(normalizedFilePath);
          get().setPendingFileNavigation(null);
        },

        openContextFileAtLine: (directory, filePath, line, column) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          const normalizedFilePath = normalizeContextTargetPath(filePath);
          const normalizedLine = Number.isFinite(line) ? Math.max(1, Math.trunc(line)) : 1;
          const normalizedColumn = Number.isFinite(column) ? Math.max(1, Math.trunc(column as number)) : 1;
          if (!normalizedDirectory || !normalizedFilePath) {
            return;
          }

          get().openContextPanelTab(normalizedDirectory, { mode: 'file', targetPath: normalizedFilePath });
          get().setPendingFileFocusPath(null);
          get().setPendingFileNavigation({
            path: normalizedFilePath,
            line: normalizedLine,
            column: normalizedColumn,
          });
        },

        openContextOverview: (directory) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          if (!normalizedDirectory) {
            return;
          }

          get().openContextPanelTab(normalizedDirectory, { mode: 'context' });
        },

        openContextPreview: (directory, url) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          const normalizedUrl = (url || '').trim();
          if (!normalizedDirectory || !normalizedUrl) {
            return;
          }

          let label: string | null = null;
          try {
            const parsed = new URL(normalizedUrl);
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
              label = parsed.host || parsed.hostname || 'Preview';
            }
          } catch {
            // ignore invalid URL
          }

          get().openContextPanelTab(normalizedDirectory, {
            mode: 'preview',
            targetPath: normalizedUrl,
            dedupeKey: normalizedUrl,
            label,
          });
        },
        openContextBrowser: (directory, url = '', options) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          if (!normalizedDirectory) return;
          const targetUrl = typeof url === 'string' && url.trim().length > 0 ? url.trim() : '';
          const existed = Boolean(
            get().contextPanelByDirectory[normalizedDirectory]?.tabs.some((tab) => tab.id === BROWSER_TAB_ID),
          );
          // A new Browser tab starts with this address as its first page.
          get().openContextPanelTab(normalizedDirectory, {
            mode: 'browser',
            targetPath: existed ? null : targetUrl,
            dedupeKey: BROWSER_TAB_DEDUPE_KEY,
            label: 'Browser',
            browserRoute: existed ? null : options?.route ?? null,
          });
          if (!existed) return;
          const target = options?.target ?? (targetUrl ? 'new' : null);
          if (!target) return;
          setBrowserTab(set, get, normalizedDirectory, (pages) => openBrowserPage(pages, {
            url: targetUrl || null,
            route: options?.route ?? null,
            target,
          }));
        },

        openBrowserPopup: (directory, openerPageId, popupId) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          if (!normalizedDirectory) return false;
          let opened = false;
          setBrowserTab(set, get, normalizedDirectory, (pages) => {
            const next = openBrowserPopupState(pages, { openerPageId, popupId });
            opened = next !== null;
            return next ?? pages;
          });
          return opened;
        },

        closeBrowserPage: (directory, pageId) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          if (!normalizedDirectory) return;
          setBrowserTab(set, get, normalizedDirectory, (pages) => closeBrowserPageState(pages, pageId));
        },

        activateBrowserPage: (directory, pageId) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          if (!normalizedDirectory) return;
          setBrowserTab(set, get, normalizedDirectory, (pages) => activateBrowserPage(pages, pageId));
        },

        updateBrowserPage: (directory, pageId, patch) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          if (!normalizedDirectory) return;
          setBrowserTab(set, get, normalizedDirectory, (pages) => updateBrowserPageState(pages, pageId, patch));
        },

        setBrowserRoutePreference: (route) => {
          set({ browserRoutePreference: normalizeBrowserRoute(route) });
        },

        setChatLinkTarget: (target) => {
          set({ chatLinkTarget: target === 'pichamber' ? 'pichamber' : 'system' });
        },

        setContextPanelTabTargetPath: (directory, tabID, targetPath) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          const normalizedTabID = (tabID || '').trim();
          if (!normalizedDirectory || !normalizedTabID) return;
          set((state) => {
            const current = state.contextPanelByDirectory[normalizedDirectory];
            if (!current) return state;
            return {
              contextPanelByDirectory: {
                ...state.contextPanelByDirectory,
                [normalizedDirectory]: setContextPanelTabTargetPath(current, normalizedTabID, targetPath),
              },
            };
          });
        },

        setActiveContextPanelTab: (directory, tabID) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          const normalizedTabID = (tabID || '').trim();
          if (!normalizedDirectory || !normalizedTabID) {
            return;
          }

          set((state) => {
            const prev = state.contextPanelByDirectory[normalizedDirectory];
            const current = touchContextPanelState(prev);
            if (!current.tabs.some((tab) => tab.id === normalizedTabID)) {
              return state;
            }

            if (current.activeTabId === normalizedTabID && current.isOpen) {
              return state;
            }

            const byDirectory = {
              ...state.contextPanelByDirectory,
              [normalizedDirectory]: {
                ...current,
                isOpen: true,
                activeTabId: normalizedTabID,
                touchedAt: Date.now(),
                tabs: current.tabs.map((tab) => (tab.id === normalizedTabID
                  ? { ...tab, touchedAt: Date.now() }
                  : tab)),
              },
            };

            return { contextPanelByDirectory: clampContextPanelRoots(byDirectory, 20) };
          });
        },

        reorderContextPanelTabs: (directory, activeTabID, overTabID) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          const normalizedActiveTabID = (activeTabID || '').trim();
          const normalizedOverTabID = (overTabID || '').trim();
          if (!normalizedDirectory || !normalizedActiveTabID || !normalizedOverTabID) {
            return;
          }

          set((state) => {
            const prev = state.contextPanelByDirectory[normalizedDirectory];
            const current = touchContextPanelState(prev);
            if (!current.tabs.some((tab) => tab.id === normalizedActiveTabID) || !current.tabs.some((tab) => tab.id === normalizedOverTabID)) {
              return state;
            }

            const next = reorderContextPanelTabs(current, normalizedActiveTabID, normalizedOverTabID);
            if (next.tabs === current.tabs) {
              return state;
            }

            const byDirectory = {
              ...state.contextPanelByDirectory,
              [normalizedDirectory]: next,
            };

            return { contextPanelByDirectory: clampContextPanelRoots(byDirectory, 20) };
          });
        },

        closeContextPanelTab: (directory, tabID) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          const normalizedTabID = (tabID || '').trim();
          if (!normalizedDirectory || !normalizedTabID) {
            return;
          }

          const closingTab = get().contextPanelByDirectory[normalizedDirectory]?.tabs
            .find((tab) => tab.id === normalizedTabID);

          set((state) => {
            const prev = state.contextPanelByDirectory[normalizedDirectory];
            const current = touchContextPanelState(prev);
            if (!current.tabs.some((tab) => tab.id === normalizedTabID)) {
              return state;
            }

            const byDirectory = {
              ...state.contextPanelByDirectory,
              [normalizedDirectory]: closeContextPanelTab(current, normalizedTabID),
            };

            return { contextPanelByDirectory: clampContextPanelRoots(byDirectory, 20) };
          });

          // Keep the editor's own open-file state in sync so a reopened
          // editor surface does not resurrect the closed file.
          if (closingTab?.mode === 'file' && closingTab.targetPath) {
            useFilesViewTabsStore.getState().removeOpenPath(normalizedDirectory, closingTab.targetPath);
          }
        },

        closeContextPanel: (directory) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          if (!normalizedDirectory) {
            return;
          }

          set((state) => {
            const prev = state.contextPanelByDirectory[normalizedDirectory];
            if (!prev || !prev.isOpen) {
              return state;
            }

            const byDirectory = {
              ...state.contextPanelByDirectory,
              [normalizedDirectory]: {
                ...touchContextPanelState(prev),
                isOpen: false,
              },
            };

            return { contextPanelByDirectory: clampContextPanelRoots(byDirectory, 20) };
          });
        },

        toggleContextPanelExpanded: (directory) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          if (!normalizedDirectory) {
            return;
          }

          set((state) => {
            const prev = state.contextPanelByDirectory[normalizedDirectory];
            const current = touchContextPanelState(prev);
            const byDirectory = {
              ...state.contextPanelByDirectory,
              [normalizedDirectory]: {
                ...current,
                expanded: !current.expanded,
              },
            };

            return { contextPanelByDirectory: clampContextPanelRoots(byDirectory, 20) };
          });
        },

        setContextPanelWidth: (directory, width) => {
          const normalizedDirectory = normalizeDirectoryPathKey((directory || '').trim());
          if (!normalizedDirectory) {
            return;
          }

          set((state) => {
            const prev = state.contextPanelByDirectory[normalizedDirectory];
            const current = touchContextPanelState(prev);
            const byDirectory = {
              ...state.contextPanelByDirectory,
              [normalizedDirectory]: {
                ...current,
                width: clampContextPanelWidth(width),
              },
            };

            return { contextPanelByDirectory: clampContextPanelRoots(byDirectory, 20) };
          });
        },

        setSessionSwitcherOpen: (open) => {
          if (get().isSessionSwitcherOpen === open) {
            return;
          }
          set({ isSessionSwitcherOpen: open });
        },

        setSessionDropdownOpen: (open) => {
          if (get().isSessionDropdownOpen === open) {
            return;
          }
          set({ isSessionDropdownOpen: open });
        },

        setMainTabGuard: (guard) => {
          if (get().mainTabGuard === guard) {
            return;
          }
          set({ mainTabGuard: guard });
        },

        setActiveMainTab: (tab) => {
          const guard = get().mainTabGuard;
          if (guard && !guard(tab)) {
            return;
          }
          activeMainTabByRuntime.set(runtimeMemoryKey(), tab);
          set({ activeMainTab: tab });
        },

        prepareForRuntimeSwitch: (runtimeKey?: string | null) => {
          activeMainTabByRuntime.set(runtimeMemoryKey(runtimeKey), get().activeMainTab);
        },

        restoreForRuntimeSwitch: (runtimeKey?: string | null) => {
          const restored = activeMainTabByRuntime.get(runtimeMemoryKey(runtimeKey)) ?? 'chat';
          set({ activeMainTab: restored });
        },

        setPendingDiffFile: (filePath, staged = false, scope = null) => {
          set({
            pendingDiffFile: filePath,
            pendingDiffStaged: filePath ? staged : false,
            pendingDiffScope: filePath ? scope : null,
          });
        },

        setPendingDiagramFile: (filePath) => {
          set({ pendingDiagramFile: filePath });
        },

        setPendingFileNavigation: (navigation) => {
          set({ pendingFileNavigation: navigation });
        },

        setPendingFileFocusPath: (path) => {
          set({ pendingFileFocusPath: path });
        },

        navigateToDiff: (filePath, staged = false, scope = null) => {
          const guard = get().mainTabGuard;
          if (guard && !guard('diff')) {
            return;
          }
          set({ pendingDiffFile: filePath, pendingDiffStaged: staged, pendingDiffScope: scope, activeMainTab: 'diff' });
        },

        consumePendingDiffFile: () => {
          const { pendingDiffFile } = get();
          if (pendingDiffFile) {
            set({ pendingDiffFile: null, pendingDiffStaged: false, pendingDiffScope: null });
          }
          return pendingDiffFile;
        },

        navigateToDiagram: (filePath) => {
          const guard = get().mainTabGuard;
          if (guard && !guard('diagram')) {
            return;
          }
          set({ pendingDiagramFile: filePath, activeMainTab: 'diagram' });
        },

        consumePendingDiagramFile: () => {
          const { pendingDiagramFile } = get();
          if (pendingDiagramFile) {
            set({ pendingDiagramFile: null });
          }
          return pendingDiagramFile;
        },

        setIsMobile: (isMobile) => {
          set({ isMobile });
        },

        toggleCommandPalette: () => {
          set((state) => ({ isCommandPaletteOpen: !state.isCommandPaletteOpen }));
        },

        setCommandPaletteOpen: (open) => {
          set({ isCommandPaletteOpen: open });
        },

        toggleHelpDialog: () => {
          set((state) => ({ isHelpDialogOpen: !state.isHelpDialogOpen }));
        },

        setHelpDialogOpen: (open) => {
          set({ isHelpDialogOpen: open });
        },

        setSessionCreateDialogOpen: (open) => {
          set({ isSessionCreateDialogOpen: open });
        },

        setArchivePageOpen: (open) => {
          set({ isArchivePageOpen: open });
        },

        closeMainSurfaces: () => {
          const state = get();
          if (!state.isArchivePageOpen) {
            return;
          }
          set({
            isArchivePageOpen: false,
          });
        },

        setSettingsDialogOpen: (open) => {
          set((state) => {
            if (!open) {
              return { isSettingsDialogOpen: false };
            }
            if (state.settingsHasOpenedOnce) {
              return { isSettingsDialogOpen: true };
            }
            return { isSettingsDialogOpen: true, settingsHasOpenedOnce: true };
          });
        },

        setModelSelectorOpen: (open) => {
          set({ isModelSelectorOpen: open });
        },

        setSidebarSection: (section) => {
          set({ sidebarSection: section });
        },

        setSettingsPage: (slug) => {
          set({ settingsPage: slug });
        },

        setSettingsProjectsSelectedId: (projectId) => {
          set({ settingsProjectsSelectedId: projectId });
        },

        setSettingsRemoteInstancesSelectedId: (instanceId) => {
          set({ settingsRemoteInstancesSelectedId: instanceId });
        },

        setEventStreamStatus: (status, hint) => {
          set({
            eventStreamStatus: status,
            eventStreamHint: hint ?? null,
          });
        },

        setShowDeletionDialog: (value) => {
          set({ showDeletionDialog: value });
        },


        setAutoDeleteEnabled: (value) => {
          set({ autoDeleteEnabled: value });
        },

        setAutoSaveEnabled: (value) => {
          set({ autoSaveEnabled: value });
        },

        setAutoDeleteAfterDays: (days) => {
          const clampedDays = Math.max(1, Math.min(365, days));
          set({ autoDeleteAfterDays: clampedDays });
        },

        setSessionRetentionAction: (value) => {
          set({ sessionRetentionAction: value });
        },

        setAutoDeleteLastRunAt: (timestamp) => {
          set({ autoDeleteLastRunAt: timestamp });
        },

        setFontSize: (size) => {
          // Clamp between 50% and 200%
          const clampedSize = Math.max(50, Math.min(200, size));
          set({ fontSize: clampedSize });
          get().applyTypography();
        },

        setGlobalDraftStarters: (refs) => {
          set({ globalDraftStarters: refs });
        },

        setDraftStartersVisible: (value) => {
          set({ draftStartersVisible: value });
        },

        setDraftWallpaper: (value) => {
          if (!isWallpaper(value)) return;
          set({ draftWallpaper: value });
        },

        setDraftWallpaperMotion: (value) => {
          set({ draftWallpaperMotion: value });
        },

        setDraftWallpaperPicture: (value) => {
          set({ draftWallpaperPicture: value === true });
        },

        setDraftWallpaperInSessions: (value) => {
          set({ draftWallpaperInSessions: value === true });
        },

        setDraftWallpaperImageVersion: (value) => {
          set({ draftWallpaperImageVersion: value });
        },

        setTerminalFontSize: (size) => {
          const rounded = Math.round(size);
          const clamped = Math.max(9, Math.min(52, rounded));
          set({ terminalFontSize: clamped });
        },

        setTerminalShell: (shell) => {
          set({ terminalShell: shell });
        },

        setTerminalLoginShells: (shells) => {
          set({ terminalLoginShells: [...new Set(shells)] });
        },

        setEditorFontSize: (size) => {
          const rounded = Math.round(size);
          const clamped = Math.max(9, Math.min(32, rounded));
          set({ editorFontSize: clamped });
        },

        setUiFont: (font) => {
          set({ uiFont: font });
        },

        setMonoFont: (font) => {
          set({ monoFont: font });
        },

        setPadding: (size) => {
          // Clamp between 50% and 200%
          const clampedSize = Math.max(50, Math.min(200, size));
          set({ padding: clampedSize });
          get().applyPadding();
        },

        setCornerRadius: (radius) => {
          set({ cornerRadius: radius });
        },

        applyTypography: () => {
          const { fontSize } = get();
          const root = document.documentElement;

          // 100 = default (1.0x), 50 = half size (0.5x), 200 = double (2.0x)
          const scale = fontSize / 100;

          const entries = Object.entries(SEMANTIC_TYPOGRAPHY) as Array<[SemanticTypographyKey, string]>;

          // Default must be SEMANTIC_TYPOGRAPHY (from CSS). Remove overrides.
          if (scale === 1) {
            for (const [key] of entries) {
              root.style.removeProperty(getTypographyVariable(key));
            }
            return;
          }

          for (const [key, baseValue] of entries) {
            const numericValue = parseFloat(baseValue);
            if (!Number.isFinite(numericValue)) {
              continue;
            }
            root.style.setProperty(getTypographyVariable(key), `${numericValue * scale}rem`);
          }
        },

        applyPadding: () => {
          const { padding } = get();
          const root = document.documentElement;

          const scale = padding / 100;

          if (scale === 1) {
            root.style.removeProperty('--padding-scale');
            root.style.removeProperty('--line-height-tight');
            root.style.removeProperty('--line-height-normal');
            root.style.removeProperty('--line-height-relaxed');
            root.style.removeProperty('--line-height-loose');
            return;
          }

          // Apply padding as a percentage scale with non-linear scaling
          // Use square root for more natural scaling at extremes
          const adjustedScale = Math.sqrt(scale);

          // Set the CSS custom property that all spacing tokens reference
          root.style.setProperty('--padding-scale', adjustedScale.toString());

          // Dampened line-height scaling at extremes
          const lineHeightScale = 1 + (scale - 1) * 0.15;

          root.style.setProperty('--line-height-tight', (1.25 * lineHeightScale).toFixed(3));
          root.style.setProperty('--line-height-normal', (1.5 * lineHeightScale).toFixed(3));
          root.style.setProperty('--line-height-relaxed', (1.625 * lineHeightScale).toFixed(3));
          root.style.setProperty('--line-height-loose', (2 * lineHeightScale).toFixed(3));
        },

        setDiffLayoutPreference: (mode) => {
          set({ diffLayoutPreference: mode });
        },

        setShowAllAgentResponses: (value) => {
          set({ showAllAgentResponses: value });
        },

        setDiffFileLayout: (filePath, mode) => {
          set((state) => ({
            diffFileLayout: {
              ...state.diffFileLayout,
              [filePath]: mode,
            },
          }));
        },

        setDiffWrapLines: (wrap) => {
          set({ diffWrapLinesOverride: wrap });
        },

        setWrapLinesByDefault: (value) => {
          set({ wrapLinesByDefault: value, diffWrapLinesOverride: null });
        },

        setDefaultProjectsDir: (value, runtimeKey) => {
          const key = runtimeMemoryKey(runtimeKey);
          const trimmed = typeof value === 'string' ? value.trim() : '';
          set((state) => {
            const next = { ...state.defaultProjectsDirByRuntime };
            if (trimmed) {
              next[key] = trimmed;
            } else {
              delete next[key];
            }
            return { defaultProjectsDirByRuntime: next };
          });
        },

        getDefaultProjectsDir: (runtimeKey) => {
          const key = runtimeMemoryKey(runtimeKey);
          return get().defaultProjectsDirByRuntime[key] ?? null;
        },

        setGitChangesViewMode: (mode) => {
          set({ gitChangesViewMode: mode });
        },
 
        setInputBarOffset: (offset) => {
          set({ inputBarOffset: offset });
        },

        setMobileKeyboardMode: (mode) => {
          set((state) => state.mobileKeyboardMode === mode ? state : { mobileKeyboardMode: mode });
        },

        toggleFavoriteModel: (providerID, modelID) => {
          set((state) => {
            const exists = state.favoriteModels.some(
              (fav) => fav.providerID === providerID && fav.modelID === modelID
            );
            
            if (exists) {
              // Remove from favorites
              return {
                favoriteModels: state.favoriteModels.filter(
                  (fav) => !(fav.providerID === providerID && fav.modelID === modelID)
                ),
              };
            } else {
              // Add to favorites (newest first)
              return {
                favoriteModels: [{ providerID, modelID }, ...state.favoriteModels],
              };
            }
          });
        },

        reorderFavoriteModel: (activeProviderID, activeModelID, overProviderID, overModelID) => {
          set((state) => {
            const oldIndex = state.favoriteModels.findIndex(
              (fav) => fav.providerID === activeProviderID && fav.modelID === activeModelID
            );
            const newIndex = state.favoriteModels.findIndex(
              (fav) => fav.providerID === overProviderID && fav.modelID === overModelID
            );

            if (oldIndex === -1 || newIndex === -1 || oldIndex === newIndex) {
              return state;
            }

            const nextFavorites = state.favoriteModels.slice();
            const [moved] = nextFavorites.splice(oldIndex, 1);
            if (!moved) {
              return state;
            }
            nextFavorites.splice(newIndex, 0, moved);
            return { favoriteModels: nextFavorites };
          });
        },

        toggleHiddenModel: (providerID, modelID) => {
          set((state) => {
            const exists = state.hiddenModels.some(
              (item) => item.providerID === providerID && item.modelID === modelID
            );

            if (exists) {
              return {
                hiddenModels: state.hiddenModels.filter(
                  (item) => !(item.providerID === providerID && item.modelID === modelID)
                ),
              };
            }

            return {
              hiddenModels: [{ providerID, modelID }, ...state.hiddenModels],
            };
          });
        },

        isHiddenModel: (providerID, modelID) => {
          const { hiddenModels } = get();
          return hiddenModels.some(
            (item) => item.providerID === providerID && item.modelID === modelID
          );
        },

        hideAllModels: (providerID, modelIDs) => {
          set((state) => {
            const current = state.hiddenModels.filter((item) => item.providerID !== providerID);
            const additions = [...new Set(modelIDs
              .filter((modelID) => typeof modelID === 'string' && modelID.length > 0))]
              .map((modelID) => ({ providerID, modelID }));
            return { hiddenModels: [...additions, ...current] };
          });
        },

        showAllModels: (providerID) => {
          set((state) => ({
            hiddenModels: state.hiddenModels.filter((item) => item.providerID !== providerID),
          }));
        },

        toggleModelProviderCollapsed: (providerID) => {
          const normalizedProviderID = typeof providerID === 'string' ? providerID.trim() : '';
          if (!normalizedProviderID) {
            return;
          }

          set((state) => {
            const isCollapsed = state.collapsedModelProviders.includes(normalizedProviderID);
            if (isCollapsed) {
              return {
                collapsedModelProviders: state.collapsedModelProviders.filter((id) => id !== normalizedProviderID),
              };
            }

            return {
              collapsedModelProviders: [...state.collapsedModelProviders, normalizedProviderID],
            };
          });
        },

        setModelProvidersCollapsed: (providerIDs, collapsed) => {
          const normalizedProviderIDs = Array.from(new Set(
            providerIDs
              .filter((providerID): providerID is string => typeof providerID === 'string')
              .map((providerID) => providerID.trim())
              .filter(Boolean)
          ));

          if (normalizedProviderIDs.length === 0) {
            return;
          }

          set((state) => {
            const scopedProviderIDs = new Set(normalizedProviderIDs);
            const untouchedProviders = state.collapsedModelProviders.filter((providerID) => !scopedProviderIDs.has(providerID));

            return {
              collapsedModelProviders: collapsed
                ? [...untouchedProviders, ...normalizedProviderIDs]
                : untouchedProviders,
            };
          });
        },

        isFavoriteModel: (providerID, modelID) => {
          const { favoriteModels } = get();
          return favoriteModels.some(
            (fav) => fav.providerID === providerID && fav.modelID === modelID
          );
        },

        addRecentModel: (providerID, modelID) => {
          set((state) => {
            // Remove existing instance if any
            const filtered = state.recentModels.filter(
              (m) => !(m.providerID === providerID && m.modelID === modelID)
            );
            // Add to front, limit to 5
            return {
              recentModels: [{ providerID, modelID }, ...filtered].slice(0, 5),
            };
          });
        },

        addRecentAgent: (agentName) => {
          const normalized = typeof agentName === 'string' ? agentName.trim() : '';
          if (!normalized) {
            return;
          }
          set((state) => {
            if (state.recentAgents.includes(normalized)) {
              return state;
            }
            const filtered = state.recentAgents;
            return {
              recentAgents: [normalized, ...filtered].slice(0, 5),
            };
          });
        },

        addRecentEffort: (providerID, modelID, variant) => {
          const provider = typeof providerID === 'string' ? providerID.trim() : '';
          const model = typeof modelID === 'string' ? modelID.trim() : '';
          if (!provider || !model) {
            return;
          }
          const key = `${provider}/${model}`;
          const normalizedVariant = typeof variant === 'string' && variant.trim().length > 0 ? variant.trim() : 'default';
          set((state) => {
            const current = state.recentEfforts[key] ?? [];
            if (current.includes(normalizedVariant)) {
              return state;
            }
            const filtered = current;
            return {
              recentEfforts: {
                ...state.recentEfforts,
                [key]: [normalizedVariant, ...filtered].slice(0, 5),
              },
            };
          });
        },

        applyTheme: () => {
          const { theme } = get();
          const root = document.documentElement;

          root.classList.remove('light', 'dark');

          if (theme === 'system') {
            const systemTheme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
            root.classList.add(systemTheme);
          } else {
            root.classList.add(theme);
          }
        },



        setTimelineDialogOpen: (open) => {
          set({ isTimelineDialogOpen: open });
        },

        setPromptNavigatorPanelOpen: (open) => {
          set({ isPromptNavigatorPanelOpen: open });
        },

        togglePromptNavigatorPanel: () => {
          set((state) => ({ isPromptNavigatorPanelOpen: !state.isPromptNavigatorPanelOpen }));
        },

        setImagePreviewOpen: (open) => {
          set({ isImagePreviewOpen: open });
        },

        setNativeNotificationsEnabled: (value) => {
          set({ nativeNotificationsEnabled: value });
        },

        setNotificationMode: (mode) => {
          set({ notificationMode: mode });
        },

        setShowTerminalQuickKeysOnDesktop: (value) => {
          set({ showTerminalQuickKeysOnDesktop: value });
        },

        setDockBadgeEnabled: (value) => {
          set({ dockBadgeEnabled: value });
        },

        setNotifyOnCompletion: (value) => { set({ notifyOnCompletion: value }); },
        setNotifyOnError: (value) => { set({ notifyOnError: value }); },
        setNotifyOnInputNeeded: (value) => { set({ notifyOnInputNeeded: value }); },
        setSummarizeLastMessage: (value) => { set({ summarizeLastMessage: value }); },
        setSummaryThreshold: (value) => { set({ summaryThreshold: value }); },
        setSummaryLength: (value) => { set({ summaryLength: value }); },
        setMaxLastMessageLength: (value) => { set({ maxLastMessageLength: value }); },
        setTimeFormatPreference: (value) => {
          set({ timeFormatPreference: value });
        },

        setWeekStartPreference: (value) => {
          set({ weekStartPreference: value });
        },
        setSidebarViewMode: (value) => {
          set({ sidebarViewMode: value });
        },
        setSessionAutoArchiveAfterDays: (value) => {
          if (!isSessionRetentionDaysSetting(value)) return;
          set({ sessionAutoArchiveAfterDays: value });
        },
        setSessionAutoDeleteAfterDays: (value) => {
          if (!isSessionRetentionDaysSetting(value)) return;
          set({ sessionAutoDeleteAfterDays: value });
        },
        setExpandedEditorToolbar: (value: boolean) => {
          set({ expandedEditorToolbar: value });
        },
        viewPagerPage: 'center',
        setViewPagerPage: (page: 'left' | 'center' | 'right') => {
          set({ viewPagerPage: page });
          set({ isSessionSwitcherOpen: page === 'left' });
        },

        setShortcutOverride: (actionId, combo) => {
          set((state) => ({
            shortcutOverrides: {
              ...state.shortcutOverrides,
              [actionId]: combo,
            },
          }));
        },

        clearShortcutOverride: (actionId) => {
          set((state) => {
            const rest = { ...state.shortcutOverrides };
            delete rest[actionId];
            return { shortcutOverrides: rest };
          });
        },

        resetAllShortcutOverrides: () => {
          set({ shortcutOverrides: {} });
        },

        setFileEditorKeymap: (value) => {
          set({ fileEditorKeymap: normalizeFileEditorKeymap(value) });
        },

        toggleExpandedInput: () => {
          set((state) => ({ isExpandedInput: !state.isExpandedInput }));
        },

        setExpandedInput: (value) => {
          set({ isExpandedInput: value });
        },
      }),
      {
        name: 'ui-store',
        storage: createDeferredSafeJSONStorage(),
        version: 23,
        migrate: (persistedState, version) => {
          if (!persistedState || typeof persistedState !== 'object') {
            return persistedState;
          }
          const state = persistedState as Record<string, unknown>;

          // v22 -> v23: migrate legacy scalar defaultProjectsDir into
          // defaultProjectsDirByRuntime (handled below for all versions).

          // v21 -> v22: the Agents surface is the Sub-agents plugin's panel,
          // opened through the generic `extension-panel` mode.
          if (version < 22) {
            state.contextPanelByDirectory = sanitizeContextPanelByDirectory(state.contextPanelByDirectory);
            if (Array.isArray(state.contextRailOrder)) {
              state.contextRailOrder = (state.contextRailOrder as unknown[]).map((id) => (id === LEGACY_AGENTS_MODE ? AGENTS_PANEL_RAIL_ID : id));
            }
          }

          // v20 -> v21: diff line wrap is now a persisted default
          // (wrapLinesByDefault) plus a session-only override. Drop any
          // stale persisted diffWrapLines key so it cannot restore behavior.
          if (version < 21) {
            delete state.diffWrapLines;
            delete state.diffWrapLinesOverride;
            if (typeof state.wrapLinesByDefault !== 'boolean') {
              state.wrapLinesByDefault = true;
            }
          }

          // v19 -> v20: retire notification templates and event toggles that
          // are not part of the completion/error notification contract.
          if (version < 20) {
            delete state.notifyOnSubtasks;
            delete state.notifyOnQuestion;
            delete state.notificationTemplates;
          }

          // v18 -> v19: retire obsolete presentation/chat preferences. Saved
          // values are stripped so they cannot restore retired behavior.
          if (version < 19) {
            delete state.showReasoningTraces;
            delete state.collapsibleThinkingBlocks;
            delete state.collapseThinkingByDefault;
            delete state.persistChatDraft;
            delete state.inputSpellcheckEnabled;
            delete state.wideChatLayoutEnabled;
            delete state.codeBlockLineWrap;
            delete state.showToolFileIcons;
            delete state.showTurnChangedFiles;
            delete state.showExpandedBashTools;
            delete state.showExpandedEditTools;
            delete state.desktopWindowControlsPosition;
            delete state.desktopWindowControlsStyle;
            delete state.mermaidRenderingMode;
            delete state.userMessageRenderingMode;
            delete state.collapsibleUserMessages;
            delete state.stickyUserHeader;
            delete state.promptNavigatorEnabled;
            delete state.showSplitAssistantMessageActions;
          }

          // v17 -> v18: drop the removed notes surface, notes tabs, and legacy notes/todo heights.
          if (version < 18) {
            delete state.notesPanelHeight;
            delete state.todoPanelHeight;
            state.contextPanelByDirectory = sanitizeContextPanelByDirectory(state.contextPanelByDirectory);
            if (Array.isArray(state.contextRailOrder)) {
              state.contextRailOrder = (state.contextRailOrder as unknown[]).filter((id) => id !== 'notes');
            }
          }

          // v16 -> v17: re-sanitize persisted context-panel state.
          // The v15→v16 migration stripped the chat-mode tabs from
          // `contextPanelByDirectory`, but devices that already shipped at
          // v16 (e.g. hosted-mobile tablet-width users browsing the desktop
          // fallback) still hold those tabs on disk because the migration
          // only runs on the v15→v16 transition. Bumping to v17 forces a
          // one-shot re-sanitize so the deprecated chat rail + tabs disappear
          // on next load without the user having to clear site data.
          if (version < 17) {
            state.contextPanelByDirectory = sanitizeContextPanelByDirectory(state.contextPanelByDirectory);
            if (Array.isArray(state.contextRailOrder)) {
              state.contextRailOrder = (state.contextRailOrder as unknown[]).filter((id) => id !== 'chat');
            }
          }

          // v15 -> v16: remove the session-chat side-panel surface and tabs.
          if (version < 16) {
            state.contextPanelByDirectory = sanitizeContextPanelByDirectory(state.contextPanelByDirectory);
            if (Array.isArray(state.contextRailOrder)) {
              state.contextRailOrder = (state.contextRailOrder as unknown[]).filter((id) => id !== 'chat');
            }
          }

          // v14 -> v15: drop the unsupported Pull Request rail and any PR tabs.
          if (version < 15) {
            state.contextPanelByDirectory = sanitizeContextPanelByDirectory(state.contextPanelByDirectory);
            if (Array.isArray(state.contextRailOrder)) {
              state.contextRailOrder = (state.contextRailOrder as unknown[]).filter((id) => id !== 'pr');
            }
          }

          // v13 -> v14: one shared context-panel width; Git owns working-tree diffs.
          if (version < 14) {
            state.contextPanelByDirectory = sanitizeContextPanelByDirectory(state.contextPanelByDirectory);
            if (Array.isArray(state.contextRailOrder)) {
              state.contextRailOrder = (state.contextRailOrder as unknown[]).filter((id) => id !== 'diff');
            }
          }
          // v12 -> v13: promote FilesView localStorage autosave toggle into the store.
          if (version < 13) {
            if (typeof state.autoSaveEnabled !== 'boolean') {
              let legacyEnabled = true;
              try {
                if (typeof localStorage !== 'undefined') {
                  const legacy = localStorage.getItem('pichamber:files:auto-save-enabled');
                  if (legacy !== null) {
                    legacyEnabled = legacy !== 'false';
                    localStorage.removeItem('pichamber:files:auto-save-enabled');
                  }
                }
              } catch {
                legacyEnabled = true;
              }
              state.autoSaveEnabled = legacyEnabled;
            }
          }

          // v11 -> v12: retired window-controls preference; strip any legacy value.
          if (version < 12) {
            delete state.desktopWindowControlsPosition;
            delete state.desktopWindowControlsStyle;
          }

          // v10 -> v11: move the previous terminal font default forward.
          if (version < 11 && state.terminalFontSize === 13) {
            state.terminalFontSize = 14;
          }

          // v9 -> v10: remove obsolete single-file diff view mode setting
          if (version < 10) {
            delete state.diffViewMode;
          }

          // v8 -> v9: initialize notes/todo panel height fields
          if (version < 9) {
            if (typeof state.notesPanelHeight !== 'number' || !Number.isFinite(state.notesPanelHeight)) {
              state.notesPanelHeight = 112;
            }
            if (typeof state.todoPanelHeight !== 'number' || !Number.isFinite(state.todoPanelHeight)) {
              state.todoPanelHeight = 259;
            }
          }

          // v2 -> v3: drop the retired memory-limit fields (the single messageLimit
          // that replaced them has since been removed too).
          if (version < 3) {
            delete state.memoryLimitHistorical;
            delete state.memoryLimitViewport;
            delete state.memoryLimitActiveSession;
          }

          // Right-sidebar state was removed with the sidebar itself; drop
          // stale persisted fields.
          delete state.isRightSidebarOpen;
          delete state.rightSidebarWidth;
          delete state.rightSidebarTab;
          delete state.workStatusExpandedSections;
          delete state.workStatusScrollTop;
          delete state.workStatusPanelEnabled;
          delete state.workStatusHiddenSections;
          // Retired presentation/chat preferences never restore behavior.
          delete state.showReasoningTraces;
          delete state.collapsibleThinkingBlocks;
          delete state.collapseThinkingByDefault;
          delete state.persistChatDraft;
          delete state.inputSpellcheckEnabled;
          delete state.wideChatLayoutEnabled;
          delete state.codeBlockLineWrap;
          delete state.showToolFileIcons;
          delete state.showTurnChangedFiles;
          delete state.showExpandedBashTools;
          delete state.showExpandedEditTools;
          delete state.desktopWindowControlsPosition;
          delete state.desktopWindowControlsStyle;
          delete state.mermaidRenderingMode;
          delete state.userMessageRenderingMode;
          delete state.collapsibleUserMessages;
          delete state.stickyUserHeader;
          delete state.promptNavigatorEnabled;
          delete state.showSplitAssistantMessageActions;
          // Retired persisted diff wrap flag (now a session-only override).
          delete state.diffWrapLines;

          state.contextPanelByDirectory = sanitizeContextPanelByDirectory(state.contextPanelByDirectory);

          if (version < 5) {
            if (!state.shortcutOverrides || typeof state.shortcutOverrides !== 'object') {
              state.shortcutOverrides = {};
            } else {
              const overrides = state.shortcutOverrides as Record<string, unknown>;
              const cleaned: Record<string, string> = {};
              for (const [key, value] of Object.entries(overrides)) {
                if (typeof key === 'string' && typeof value === 'string') {
                  cleaned[key] = value;
                }
              }
              state.shortcutOverrides = cleaned;
            }
          }

          if (version < 6) {
            state.contextPanelByDirectory = sanitizeContextPanelByDirectory(state.contextPanelByDirectory);
          }

          if (version < 7) {
            state.contextPanelByDirectory = sanitizeContextPanelByDirectory(state.contextPanelByDirectory);
          }

          if (version < 8) {
            if (state.gitChangesViewMode !== 'flat' && state.gitChangesViewMode !== 'tree') {
              state.gitChangesViewMode = 'flat';
            }
          }

          state.fileEditorKeymap = normalizeFileEditorKeymap(state.fileEditorKeymap);

          state.githubSelectedRepoByDirectory = clampGitHubSelectionRoots(
            sanitizeGitHubSelectionByDirectory(state.githubSelectedRepoByDirectory),
            GITHUB_SELECTION_MAX_ROOTS,
          );

          if (typeof state.autoSaveEnabled !== 'boolean') {
            state.autoSaveEnabled = true;
          }

          if (typeof state.wrapLinesByDefault !== 'boolean') {
            state.wrapLinesByDefault = true;
          }

          const rawDefaultProjectsByRuntime = (state as { defaultProjectsDirByRuntime?: unknown }).defaultProjectsDirByRuntime;
          const sanitizedDefaultProjectsByRuntime: Record<string, string> = {};
          if (rawDefaultProjectsByRuntime && typeof rawDefaultProjectsByRuntime === 'object' && !Array.isArray(rawDefaultProjectsByRuntime)) {
            for (const [rawKey, rawVal] of Object.entries(rawDefaultProjectsByRuntime as Record<string, unknown>)) {
              const key = rawKey.trim();
              const val = typeof rawVal === 'string' ? rawVal.trim() : '';
              if (key && val) sanitizedDefaultProjectsByRuntime[key] = val;
            }
          }
          // Migrate legacy scalar value from earlier dev builds into the active runtime key.
          const legacyDefaultProjectsDir = (state as { defaultProjectsDir?: unknown }).defaultProjectsDir;
          if (typeof legacyDefaultProjectsDir === 'string') {
            const legacyTrimmed = legacyDefaultProjectsDir.trim();
            const currentKey = runtimeMemoryKey();
            if (legacyTrimmed && !sanitizedDefaultProjectsByRuntime[currentKey]) {
              sanitizedDefaultProjectsByRuntime[currentKey] = legacyTrimmed;
            }
          }
          state.defaultProjectsDirByRuntime = sanitizedDefaultProjectsByRuntime;
          delete (state as { defaultProjectsDir?: unknown }).defaultProjectsDir;

          state.contextRailOrder = Array.isArray(state.contextRailOrder)
            ? (state.contextRailOrder as unknown[]).filter((id): id is string => typeof id === 'string' && id.trim() !== '' && id !== 'pr' && id !== 'diff' && id !== 'chat' && id !== 'notes')
            : [];

          state.contextRailHidden = Array.isArray(state.contextRailHidden)
            ? (state.contextRailHidden as unknown[]).filter((id): id is string => typeof id === 'string' && id.trim() !== '').slice(-200)
            : [];

          return state;
        },
        partialize: (state) => ({
          theme: state.theme,
          isSidebarOpen: state.isSidebarOpen,
          sidebarWidth: state.sidebarWidth,
          contextPanelByDirectory: state.contextPanelByDirectory,
          browserRoutePreference: state.browserRoutePreference,
          chatLinkTarget: state.chatLinkTarget,
          contextRailOrder: state.contextRailOrder,
          contextRailHidden: state.contextRailHidden,
          contextEditorTreeVisible: state.contextEditorTreeVisible,
          contextEditorTreeWidth: state.contextEditorTreeWidth,
          githubSelectedRepoByDirectory: state.githubSelectedRepoByDirectory,
          isSessionSwitcherOpen: state.isSessionSwitcherOpen,
          activeMainTab: state.activeMainTab,
          sidebarSection: state.sidebarSection,
          settingsPage: state.settingsPage,
          settingsHasOpenedOnce: state.settingsHasOpenedOnce,
          settingsProjectsSelectedId: state.settingsProjectsSelectedId,
          settingsRemoteInstancesSelectedId: state.settingsRemoteInstancesSelectedId,
          isSessionCreateDialogOpen: state.isSessionCreateDialogOpen,
          // Note: isSettingsDialogOpen intentionally NOT persisted
          showDeletionDialog: state.showDeletionDialog,
          autoDeleteEnabled: state.autoDeleteEnabled,
          autoSaveEnabled: state.autoSaveEnabled,
          autoDeleteAfterDays: state.autoDeleteAfterDays,
          sessionRetentionAction: state.sessionRetentionAction,
          autoDeleteLastRunAt: state.autoDeleteLastRunAt,
          fontSize: state.fontSize,
          globalDraftStarters: state.globalDraftStarters,
          terminalFontSize: state.terminalFontSize,
          terminalShell: state.terminalShell,
          terminalLoginShells: state.terminalLoginShells,
          editorFontSize: state.editorFontSize,
          uiFont: state.uiFont,
          monoFont: state.monoFont,
          padding: state.padding,
          cornerRadius: state.cornerRadius,
          favoriteModels: state.favoriteModels,
          hiddenModels: state.hiddenModels,
          collapsedModelProviders: state.collapsedModelProviders,
          recentModels: state.recentModels,
          recentAgents: state.recentAgents,
          recentEfforts: state.recentEfforts,
          diffLayoutPreference: state.diffLayoutPreference,
          showAllAgentResponses: state.showAllAgentResponses,
          wrapLinesByDefault: state.wrapLinesByDefault,
          defaultProjectsDirByRuntime: state.defaultProjectsDirByRuntime,
          gitChangesViewMode: state.gitChangesViewMode,
          nativeNotificationsEnabled: state.nativeNotificationsEnabled,
          notificationMode: state.notificationMode,
          showTerminalQuickKeysOnDesktop: state.showTerminalQuickKeysOnDesktop,
          dockBadgeEnabled: state.dockBadgeEnabled,
          notifyOnCompletion: state.notifyOnCompletion,
          notifyOnError: state.notifyOnError,
          notifyOnInputNeeded: state.notifyOnInputNeeded,
          summarizeLastMessage: state.summarizeLastMessage,
          summaryThreshold: state.summaryThreshold,
          summaryLength: state.summaryLength,
          maxLastMessageLength: state.maxLastMessageLength,
          timeFormatPreference: state.timeFormatPreference,
          weekStartPreference: state.weekStartPreference,
          sidebarViewMode: state.sidebarViewMode,
          sessionAutoArchiveAfterDays: state.sessionAutoArchiveAfterDays,
          sessionAutoDeleteAfterDays: state.sessionAutoDeleteAfterDays,
          expandedEditorToolbar: state.expandedEditorToolbar,
          draftStartersVisible: state.draftStartersVisible,
          draftWallpaper: state.draftWallpaper,
          draftWallpaperMotion: state.draftWallpaperMotion,
          draftWallpaperPicture: state.draftWallpaperPicture,
          draftWallpaperInSessions: state.draftWallpaperInSessions,
          draftWallpaperImageVersion: state.draftWallpaperImageVersion,
          shortcutOverrides: state.shortcutOverrides,
          fileEditorKeymap: state.fileEditorKeymap,
        })
      }
    ),
    {
      name: 'ui-store'
    }
  )
);
