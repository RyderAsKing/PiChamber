import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Theme, ThemeMode } from '@/types/theme';
import { isDesktopLocalOriginActive, type DesktopSettings } from '@/lib/desktop';
import { setDesktopWindowTheme } from '@/lib/desktopNative';
import { applyTheme } from '@/lib/theme/cssGenerator';
import { withInkStates } from '@/lib/theme/inkStates';
import { updateDesktopSettings } from '@/lib/persistence';
import {
  themes,
  getThemeById,
  getDefaultTheme,
  DEFAULT_LIGHT_THEME_ID,
  DEFAULT_DARK_THEME_ID,
} from '@/lib/theme/themes';
import { withPrColors } from '@/lib/theme/themes/prColors';
import { getSafeStorage } from '@/stores/utils/safeStorage';
import { ThemeSystemContext, type ThemeContextValue } from './theme-system-context';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { isValidTheme } from './theme-validation';
import { subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';

type Variant = Theme['metadata']['variant'];

type ThemePreferences = {
  themeMode: ThemeMode;
  lightThemeId: string;
  darkThemeId: string;
};

const DEFAULT_PREFERENCES: ThemePreferences = {
  themeMode: 'system',
  lightThemeId: DEFAULT_LIGHT_THEME_ID,
  darkThemeId: DEFAULT_DARK_THEME_ID,
};

const isVariant = (value: unknown): value is Variant => value === 'light' || value === 'dark';
const isThemeMode = (value: unknown): value is ThemeMode => value === 'system' || isVariant(value);

/** The same object when nothing changes, so a repeated value draws and saves nothing. */
const withChanges = (preferences: ThemePreferences, changes: Partial<ThemePreferences>): ThemePreferences => {
  const next = { ...preferences, ...changes };
  const isSame = next.themeMode === preferences.themeMode
    && next.lightThemeId === preferences.lightThemeId
    && next.darkThemeId === preferences.darkThemeId;
  return isSame ? preferences : next;
};

const withStoredPreferences = (preferences: ThemePreferences): ThemePreferences => {
  const storage = getSafeStorage();
  const themeMode = storage.getItem('themeMode');
  return withChanges(preferences, {
    themeMode: isThemeMode(themeMode) ? themeMode : preferences.themeMode,
    lightThemeId: storage.getItem('lightThemeId')?.trim() || preferences.lightThemeId,
    darkThemeId: storage.getItem('darkThemeId')?.trim() || preferences.darkThemeId,
  });
};

/** What an install kept before it stored a mode and a theme per variant. */
const readLegacyPreferences = (): ThemePreferences => {
  const storage = getSafeStorage();
  const useSystemTheme = storage.getItem('useSystemTheme');
  if (useSystemTheme === null) {
    const variant = storage.getItem('selectedThemeVariant');
    return { ...DEFAULT_PREFERENCES, themeMode: isVariant(variant) ? variant : 'system' };
  }
  const theme = useSystemTheme === 'true' ? undefined : getThemeById(storage.getItem('selectedThemeId') ?? '');
  if (!theme) return DEFAULT_PREFERENCES;
  const { id, variant } = theme.metadata;
  return {
    ...DEFAULT_PREFERENCES,
    themeMode: variant,
    [variant === 'dark' ? 'darkThemeId' : 'lightThemeId']: id,
  };
};

const readInitialPreferences = (): ThemePreferences => withStoredPreferences(
  isThemeMode(getSafeStorage().getItem('themeMode')) ? DEFAULT_PREFERENCES : readLegacyPreferences(),
);

const darkSystemQuery = () => window.matchMedia('(prefers-color-scheme: dark)');

const suppressTransitionsForThemeSwitch = () => {
  const root = document.documentElement;
  root.classList.add('oc-theme-switching');

  const frame = window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      root.classList.remove('oc-theme-switching');
    });
  });

  return () => {
    window.cancelAnimationFrame(frame);
    root.classList.remove('oc-theme-switching');
  };
};

const setThemeColorMeta = (selector: string, color: string, media?: string): void => {
  let meta = document.querySelector(selector);
  if (!meta) {
    meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    if (media) meta.setAttribute('media', media);
    document.head.appendChild(meta);
  }
  meta.setAttribute('content', color);
};

const updateBrowserChrome = (theme: Theme): void => {
  const color = theme.colors.surface.background;
  const media = `(prefers-color-scheme: ${theme.metadata.variant})`;
  document.body.style.backgroundColor = color;
  setThemeColorMeta('meta[name="theme-color"]', color);
  setThemeColorMeta(`meta[name="theme-color"][media="${media}"]`, color, media);
};

/**
 * `shownVariant` is what a host such as VS Code asks for. It decides only what
 * is on screen: the mode the user chose for PiChamber stays, and stays saved.
 */
export function ThemeSystemProvider({ children, shownVariant }: { children: React.ReactNode; shownVariant?: Variant }) {
  const [preferences, setPreferences] = useState(readInitialPreferences);
  const [systemPrefersDark, setSystemPrefersDark] = useState(() => darkSystemQuery().matches);
  const [customThemes, setCustomThemes] = useState<Theme[]>([]);
  const [developmentThemes, setDevelopmentThemes] = useState<Theme[]>([]);
  const [customThemesLoading, setCustomThemesLoading] = useState(false);
  const customThemesRequestRef = useRef(0);
  const { themeMode, lightThemeId, darkThemeId } = preferences;

  // Custom themes first so they can override built-ins with the same id.
  // Vite publishes valid built-in JSON edits as development themes, which
  // avoids a full page reload for theme work.
  const availableThemes = useMemo(() => {
    const byId = new Map<string, Theme>();
    for (const theme of [...customThemes, ...developmentThemes, ...themes]) {
      if (!byId.has(theme.metadata.id)) byId.set(theme.metadata.id, theme);
    }
    return [...byId.values()];
  }, [customThemes, developmentThemes]);

  useEffect(() => {
    const handleThemeHmr = (event: Event) => {
      const theme = (event as CustomEvent<unknown>).detail;
      if (!isValidTheme(theme)) return;
      const nextTheme = withPrColors(theme);
      setDevelopmentThemes((previous) => [
        ...previous.filter((candidate) => candidate.metadata.id !== nextTheme.metadata.id),
        nextTheme,
      ]);
    };

    window.addEventListener('pichamber:theme-hmr', handleThemeHmr);
    return () => window.removeEventListener('pichamber:theme-hmr', handleThemeHmr);
  }, []);

  const findTheme = useCallback(
    (themeId: string | undefined, variant: Variant): Theme | undefined => availableThemes.find(
      ({ metadata }) => metadata.id === themeId && metadata.variant === variant,
    ),
    [availableThemes],
  );

  const [lightTheme, darkTheme] = useMemo(() => {
    const themeOrFirst = (themeId: string, variant: Variant): Theme => findTheme(themeId, variant)
      ?? availableThemes.find(({ metadata }) => metadata.variant === variant)
      ?? getDefaultTheme(variant === 'dark');
    return [themeOrFirst(lightThemeId, 'light'), themeOrFirst(darkThemeId, 'dark')];
  }, [availableThemes, darkThemeId, findTheme, lightThemeId]);

  const prefersDark = themeMode === 'system' ? systemPrefersDark : themeMode === 'dark';
  const { id: currentThemeId, variant: currentVariant } = (prefersDark ? darkTheme : lightTheme).metadata;
  // Hover, pressed, border and selection come from the theme's ink, so the
  // editor, terminal and diagrams read the same states the CSS does.
  const showsDark = shownVariant ? shownVariant === 'dark' : prefersDark;
  const currentTheme = useMemo(
    () => withInkStates(showsDark ? darkTheme : lightTheme),
    [darkTheme, lightTheme, showsDark],
  );

  const reloadCustomThemes = useCallback(async () => {
    const request = ++customThemesRequestRef.current;
    const isLatest = () => request === customThemesRequestRef.current;
    setCustomThemesLoading(true);
    try {
      const response = await runtimeFetch('/api/pi/themes', {
        credentials: isDesktopLocalOriginActive() ? 'omit' : 'include',
        headers: { Accept: 'application/json' },
      });
      // A refused sign-in is handled by the UI auth gate.
      if (!response.ok) return;
      const payload = await response.json();
      if (isLatest()) setCustomThemes(Array.isArray(payload?.themes) ? payload.themes.filter(isValidTheme) : []);
    } catch {
      // The themes already loaded stay.
    } finally {
      if (isLatest()) setCustomThemesLoading(false);
    }
  }, []);

  useEffect(() => {
    void reloadCustomThemes();
    return subscribeRuntimeEndpointChanged((detail) => {
      if (detail.runtimeKey === detail.previousRuntimeKey) return;
      setCustomThemes([]);
      void reloadCustomThemes();
    });
  }, [reloadCustomThemes]);

  const hasAppliedThemeRef = useRef(false);
  useLayoutEffect(() => {
    // Only a real switch needs transitions suppressed. On the first
    // application the app's elements were just inserted and have no prior
    // computed style, so nothing can transition; toggling the root class there
    // only forces two extra full-tree style recalculations during startup.
    const restoreTransitions = hasAppliedThemeRef.current ? suppressTransitionsForThemeSwitch() : undefined;
    hasAppliedThemeRef.current = true;
    applyTheme(currentTheme);
    updateBrowserChrome(currentTheme);
    return restoreTransitions;
  }, [currentTheme]);

  useEffect(() => {
    if (themeMode !== 'system') return;
    const query = darkSystemQuery();
    const handleChange = (event: MediaQueryListEvent) => setSystemPrefersDark(event.matches);

    setSystemPrefersDark(query.matches);
    query.addEventListener('change', handleChange);
    return () => query.removeEventListener('change', handleChange);
  }, [themeMode]);

  useEffect(() => {
    const both = {
      lightThemeId,
      darkThemeId,
      // The splash screen (packages/web/index.html) runs before the theme CSS
      // variables load; this is just enough to theme it on the next start.
      splashBgLight: lightTheme.colors.surface.background,
      splashFgLight: lightTheme.colors.surface.foreground,
      splashBgDark: darkTheme.colors.surface.background,
      splashFgDark: darkTheme.colors.surface.foreground,
    };
    const useSystemTheme = themeMode === 'system';
    const stored = {
      ...both,
      themeMode,
      useSystemTheme: String(useSystemTheme),
      selectedThemeId: currentThemeId,
      selectedThemeVariant: currentVariant,
    };
    for (const [key, value] of Object.entries(stored)) getSafeStorage().setItem(key, value);
    void updateDesktopSettings({ ...both, themeId: currentThemeId, themeVariant: currentVariant, useSystemTheme });
  }, [currentThemeId, currentVariant, darkTheme, darkThemeId, lightTheme, lightThemeId, themeMode]);

  useEffect(() => {
    void setDesktopWindowTheme(themeMode, currentVariant);
  }, [currentVariant, themeMode]);

  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage) return;
      if (!['themeMode', 'lightThemeId', 'darkThemeId'].includes(event.key ?? '')) return;
      setPreferences(withStoredPreferences);
    };
    const handleSettingsSynced = (event: Event) => {
      const settings = (event as CustomEvent<DesktopSettings>).detail;
      setPreferences((previous) => withChanges(previous, {
        themeMode: settings.useSystemTheme === true ? 'system'
          : settings.useSystemTheme === false && isVariant(settings.themeVariant) ? settings.themeVariant
            : previous.themeMode,
        lightThemeId: settings.lightThemeId?.trim() || previous.lightThemeId,
        darkThemeId: settings.darkThemeId?.trim() || previous.darkThemeId,
      }));
    };

    window.addEventListener('storage', handleStorage);
    window.addEventListener('pichamber:settings-synced', handleSettingsSynced);
    return () => {
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener('pichamber:settings-synced', handleSettingsSynced);
    };
  }, []);

  const setThemeMode = useCallback((mode: ThemeMode) => {
    setPreferences((previous) => withChanges(previous, { themeMode: mode }));
  }, []);

  /**
   * Picks a theme family: its light half for light mode and its dark half for
   * dark mode, in one update. The mode is left alone, except that a family
   * without the variant on screen switches to the one it has, so picking it
   * always shows it.
   */
  const setThemeFamily = useCallback(
    (lightId: string | undefined, darkId: string | undefined) => {
      const light = findTheme(lightId, 'light');
      const dark = findTheme(darkId, 'dark');
      if (!light && !dark) return;
      const isVariantMissing = currentVariant === 'dark' ? !dark : !light;

      setPreferences((previous) => withChanges(previous, {
        lightThemeId: light?.metadata.id ?? previous.lightThemeId,
        darkThemeId: dark?.metadata.id ?? previous.darkThemeId,
        themeMode: isVariantMissing ? (dark ? 'dark' : 'light') : previous.themeMode,
      }));
    },
    [currentVariant, findTheme],
  );

  const value: ThemeContextValue = {
    currentTheme,
    availableThemes,
    customThemesLoading,
    reloadCustomThemes,
    themeMode,
    setThemeMode,
    lightThemeId,
    darkThemeId,
    setThemeFamily,
  };

  return (
    <ThemeSystemContext.Provider value={value}>
      {children}
    </ThemeSystemContext.Provider>
  );
}
