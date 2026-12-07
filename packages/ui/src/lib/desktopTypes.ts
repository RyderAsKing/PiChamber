import type { ProjectEntry, TerminalShell } from '@/lib/api/types';
import type { CommandTrigger } from '@/lib/pi/command-triggers';
import type { DraftStarterRef } from '@/lib/draftStarters';
import type { MobileKeyboardMode } from '@/lib/mobileKeyboardMode';
import type { SidebarViewMode } from '@/lib/sidebarViewMode';
import type { Wallpaper } from '@/lib/wallpaper';

export type ManagedRemoteTunnelPreset = {
  id: string;
  name: string;
  hostname: string;
};

export type UpdateInfo = {
  available: boolean;
  version?: string;
  currentVersion: string;
  body?: string;
  date?: string;
  releaseUrl?: string;
  downloadUrl?: string;
  nextSuggestedCheckInSec?: number;
  packageManager?: string;
  updateCommand?: string;
  channel?: 'stable' | 'rc';
};

export type UpdateProgress = {
  downloaded: number;
  total?: number;
};

export type DesktopSettings = {
  themeId?: string;
  useSystemTheme?: boolean;
  themeVariant?: 'light' | 'dark';
  lightThemeId?: string;
  darkThemeId?: string;
  splashBgLight?: string;
  splashFgLight?: string;
  splashBgDark?: string;
  splashFgDark?: string;
  lastDirectory?: string;
  homeDirectory?: string;
  desktopLanAccessEnabled?: boolean;
  desktopKeepAwakeEnabled?: boolean;
  desktopProcessPerformanceRecordingEnabled?: boolean;
  desktopMinimizeToTrayEnabled?: boolean;
  desktopCloseToTrayEnabled?: boolean;
  desktopMacMenuBarEnabled?: boolean;
  desktopUpdateChannel?: 'stable' | 'rc';
  serverUpdateChannel?: 'stable' | 'rc';
  desktopUiPassword?: string;
  projects?: ProjectEntry[];
  activeProjectId?: string;
  securityScopedBookmarks?: string[];
  pinnedDirectories?: string[];
  showDeletionDialog?: boolean;
  nativeNotificationsEnabled?: boolean;
  notificationMode?: 'always' | 'hidden-only';
  notifyOnCompletion?: boolean;
  notifyOnError?: boolean;
  notifyOnInputNeeded?: boolean;

  summarizeLastMessage?: boolean;
  summaryThreshold?: number;
  summaryLength?: number;
  maxLastMessageLength?: number;

  usageAutoRefresh?: boolean;
  usageRefreshIntervalMs?: number;
  usageDisplayMode?: 'usage' | 'remaining';
  usageShowPredValues?: boolean;
  usageDropdownProviders?: string[];
  usageSelectedModels?: Record<string, string[]>;
  usageCollapsedFamilies?: Record<string, string[]>;
  usageExpandedFamilies?: Record<string, string[]>;
  usageModelGroups?: Record<string, {
    customGroups?: Array<{ id: string; label: string; models: string[]; order: number }>;
    modelAssignments?: Record<string, string>;
    renamedGroups?: Record<string, string>;
  }>;
  autoDeleteEnabled?: boolean;
  autoSaveEnabled?: boolean;
  autoDeleteAfterDays?: number;
  sessionRetentionAction?: 'archive' | 'delete';
  tunnelProvider?: string;
  tunnelMode?: 'managed-remote' | 'managed-local';
  tunnelBootstrapTtlMs?: number | null;
  tunnelSessionTtlMs?: number;
  managedLocalTunnelConfigPath?: string | null;
  managedRemoteTunnelHostname?: string;
  managedRemoteTunnelToken?: string | null;
  hasManagedRemoteTunnelToken?: boolean;
  managedRemoteTunnelPresets?: ManagedRemoteTunnelPreset[];
  managedRemoteTunnelSelectedPresetId?: string;
  managedRemoteTunnelPresetTokens?: Record<string, string>;
  defaultModel?: string;
  defaultVariant?: string;
  smallModelUseDefault?: boolean;
  smallModelOverride?: string;
  walkthroughModelOverride?: string;
  openInAppId?: string;
  followUpBehavior?: 'steer' | 'queue';
  queueModeEnabled?: boolean;
  zenModel?: string;
  gitProviderId?: string;
  gitModelId?: string;
  pwaAppName?: string;
  pwaOrientation?: 'system' | 'portrait' | 'landscape';
  mobileKeyboardMode?: MobileKeyboardMode;
  timeFormatPreference?: 'auto' | '12h' | '24h';
  weekStartPreference?: 'auto' | 'sunday' | 'monday';
  sidebarViewMode?: SidebarViewMode;
  /** Retired Settle setting (days, 0 off); read once by the server to migrate, no longer written. */
  sidebarAutoSettleAfterDays?: number;
  /** Days without activity before a session is archived; 0 turns it off. */
  sessionAutoArchiveAfterDays?: number;
  /** Days after archiving before a session is deleted; 0 turns it off. */
  sessionAutoDeleteAfterDays?: number;
  expandedEditorToolbar?: boolean;
  wrapLinesByDefault?: boolean;
  fontSize?: number;
  terminalFontSize?: number;
  terminalShell?: TerminalShell;
  terminalLoginShells?: TerminalShell[];
  editorFontSize?: number;
  uiFont?: string;
  monoFont?: string;
  padding?: number;
  cornerRadius?: number;
  inputBarOffset?: number;
  shortcutOverrides?: Record<string, string>;
  commandTriggers?: CommandTrigger[];

  favoriteModels?: Array<{ providerID: string; modelID: string }>;
  hiddenModels?: Array<{ providerID: string; modelID: string }>;
  collapsedModelProviders?: string[];
  recentModels?: Array<{ providerID: string; modelID: string }>;
  recentAgents?: string[];
  recentEfforts?: Record<string, string[]>;
  diffLayoutPreference?: 'dynamic' | 'inline' | 'side-by-side';
  /** True renders every mid-turn agent response of a turn outside the activity rail. */
  showAllAgentResponses?: boolean;
  gitChangesViewMode?: 'flat' | 'tree';
  filesViewShowGitignored?: boolean;

  messageLimit?: number;

  responseStyleEnabled?: boolean;
  responseStylePreset?: 'concise' | 'detailed' | 'mentor' | 'pushback' | 'noFiller' | 'matchEnergy' | 'warmPeer' | 'custom';
  responseStyleCustomInstructions?: string;
  draftStarters?: DraftStarterRef[];
  draftStartersVisible?: boolean;
  /** Wallpaper behind the new-session screen. */
  draftWallpaper?: Wallpaper;
  /** Whether the wallpaper's pattern drifts. */
  draftWallpaperMotion?: boolean;
  /** Whether the uploaded picture shows behind the wallpaper, which then takes its colours. */
  draftWallpaperPicture?: boolean;
  /** Whether the wallpaper also shows, still and faint, at the top of open sessions. */
  draftWallpaperInSessions?: boolean;
  /** Version of the server's wallpaper picture; null when there is none. */
  draftWallpaperImageVersion?: string | null;
  draftStartersScheduleTaskAdded?: boolean;
};

export type DesktopBridgeGlobal = {
  invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  openDialog?: (options: Record<string, unknown>) => Promise<unknown>;
  grantFileAccess?: (path: string) => Promise<unknown>;
  openExternal?: (url: string) => Promise<unknown>;
  listen?: (
    event: string,
    handler: (evt: { payload?: unknown }) => void,
  ) => Promise<() => void>;
};

export type ElectronRuntimeGlobal = {
  runtime?: string;
  arch?: string;
  trayEnabled?: boolean;
};

export type LaunchAtLoginStatus = {
  supported: boolean;
  enabled: boolean;
};

export type KeepAwakeStatus = {
  supported: boolean;
  enabled: boolean;
  active: boolean;
};

export type MinimizeToTrayStatus = {
  supported: boolean;
  enabled: boolean;
};

export type CloseToTrayStatus = {
  supported: boolean;
  enabled: boolean;
};

export type ProcessPerformanceRecordingStatus = {
  supported: boolean;
  enabled: boolean;
  active: boolean;
};

export type InstalledDesktopAppInfo = {
  name: string;
  iconDataUrl?: string | null;
};

export type FetchDesktopInstalledAppsResult = {
  apps: InstalledDesktopAppInfo[];
  success: boolean;
  hasCache: boolean;
  isCacheStale: boolean;
};
