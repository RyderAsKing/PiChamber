import type { DesktopSettings } from '@/lib/desktop';
import { PWA_NAME_STORAGE_KEY, normalizePwaName } from '@/lib/pwaKeys';
import { setStoredMobileKeyboardMode } from '@/lib/mobileKeyboardMode';

export const applyPersistedHomeDirectoryToWindow = (homeDirectory: string): void => {
  if (typeof window === 'undefined' || window.__PICHAMBER_HOME__) return;
  try {
    window.__PICHAMBER_HOME__ = homeDirectory;
  } catch {
    /* read-only contextBridge property — leave preload-seeded value */
  }
};

/** Keeps what the next start needs before the settings document has been read. */
export const persistToLocalStorage = (settings: DesktopSettings): void => {
  const projects = settings.projects ?? [];
  const collapsed = projects.filter((project) => project.sidebarCollapsed === true).map((project) => project.id);
  const flagText = (value: boolean | undefined) => value?.toString();
  const listText = (value: unknown[]) => (value.length > 0 ? JSON.stringify(value) : undefined);

  const mirrored: Record<string, string | undefined> = {
    selectedThemeId: settings.themeId,
    selectedThemeVariant: settings.themeVariant,
    lightThemeId: settings.lightThemeId,
    darkThemeId: settings.darkThemeId,
    useSystemTheme: flagText(settings.useSystemTheme),
    lastDirectory: settings.lastDirectory,
    homeDirectory: settings.homeDirectory,
    projects: listText(projects),
    activeProjectId: settings.activeProjectId,
    'oc.sessions.projectCollapse': listText(collapsed),
    filesViewShowGitignored: flagText(settings.filesViewShowGitignored),
    openInAppId: settings.openInAppId,
    [PWA_NAME_STORAGE_KEY]: normalizePwaName(settings.pwaAppName, ''),
  };
  for (const [key, value] of Object.entries(mirrored)) {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  }
  if (settings.homeDirectory) applyPersistedHomeDirectoryToWindow(settings.homeDirectory);
  setStoredMobileKeyboardMode(settings.mobileKeyboardMode);
};

export const dispatchSettingsSynced = (settings: DesktopSettings): void => {
  window.dispatchEvent(new CustomEvent<DesktopSettings>('pichamber:settings-synced', { detail: settings }));
};
