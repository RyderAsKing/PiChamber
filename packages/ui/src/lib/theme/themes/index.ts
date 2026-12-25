import type { Theme } from '@/types/theme';
import { presetThemes } from './presets';
import { withPrColors } from './prColors';
import flexokiLightRaw from './flexoki-light.json';
import flexokiDarkRaw from './flexoki-dark.json';
import pichamberLightRaw from './pichamber-light.json';
import pichamberDarkRaw from './pichamber-dark.json';

const flexokiLightTheme = withPrColors(flexokiLightRaw as Theme);
const flexokiDarkTheme = withPrColors(flexokiDarkRaw as Theme);
const pichamberLightTheme = withPrColors(pichamberLightRaw as Theme);
const pichamberDarkTheme = withPrColors(pichamberDarkRaw as Theme);

export const DEFAULT_LIGHT_THEME_ID = 'pichamber-light' as const;
export const DEFAULT_DARK_THEME_ID = 'pichamber-dark' as const;

export const themes: Theme[] = [
  pichamberLightTheme,
  pichamberDarkTheme,
  flexokiLightTheme,
  flexokiDarkTheme,
  ...presetThemes,
];

/** What the default themes were called before they were renamed. */
const RENAMED_THEMES: Record<string, string> = {
  'app-light': DEFAULT_LIGHT_THEME_ID,
  'app-dark': DEFAULT_DARK_THEME_ID,
};

export function getThemeById(id: string): Theme | undefined {
  const currentId = RENAMED_THEMES[id] ?? id;
  return themes.find((theme) => theme.metadata.id === currentId);
}

export const getDefaultTheme = (prefersDark: boolean): Theme => (
  prefersDark ? pichamberDarkTheme : pichamberLightTheme
);
