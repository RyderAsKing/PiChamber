import { mount, setGlobal, settle } from '@/test-kit/page';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { DesktopSettings } from '@/lib/desktop';
import type { ThemeSystemProvider as Provider } from './ThemeSystemContext';
import type { ThemeContextValue } from './theme-system-context';

const saved: Partial<DesktopSettings>[] = [];
mock.module('@/lib/persistence', () => ({
  updateDesktopSettings: async (changes: Partial<DesktopSettings>) => { saved.push(changes); },
}));
const systemListeners = new Set<(event: { matches: boolean }) => void>();
let systemIsDark = false;
setGlobal('matchMedia', () => ({
  get matches() { return systemIsDark; },
  addEventListener: (_: string, listener: (event: { matches: boolean }) => void) => systemListeners.add(listener),
  removeEventListener: (_: string, listener: (event: { matches: boolean }) => void) => systemListeners.delete(listener),
}));
let serverThemes: unknown[] = [];
setGlobal('fetch', async () => Response.json({ themes: serverThemes }));

const { ThemeSystemProvider } = await import('./ThemeSystemContext');
const { useThemeSystem } = await import('./useThemeSystem');
const { getThemeById } = await import('@/lib/theme/themes');

let shown: ThemeContextValue;
const Probe = () => {
  shown = useThemeSystem();
  return null;
};
const open = async (stored: Record<string, string> = {}, props: Omit<React.ComponentProps<typeof Provider>, 'children'> = {}) => {
  for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value);
  await mount(<ThemeSystemProvider {...props}><Probe /></ThemeSystemProvider>);
  await settle();
};
const state = () => [shown.themeMode, shown.lightThemeId, shown.darkThemeId, shown.currentTheme.metadata.id];
const DEFAULTS = ['pichamber-light', 'pichamber-dark'];

beforeEach(() => {
  localStorage.clear();
  saved.length = 0;
  systemIsDark = false;
  serverThemes = [];
});
afterEach(() => { systemListeners.clear(); });

test.each([
  ['nothing saved follows the system', {}, ['system', ...DEFAULTS, 'pichamber-light']],
  ['a saved mode and family', { themeMode: 'dark', lightThemeId: ' nord-light ', darkThemeId: 'nord' }, ['dark', 'nord-light', 'nord', 'pichamber-dark']],
  ['an old install that followed the system', { useSystemTheme: 'true', selectedThemeId: 'flexoki-dark' }, ['system', ...DEFAULTS, 'pichamber-light']],
  ['an old install on one theme', { useSystemTheme: 'false', selectedThemeId: 'flexoki-dark' }, ['dark', 'pichamber-light', 'flexoki-dark', 'flexoki-dark']],
  ['an old install on a theme that is gone', { useSystemTheme: 'false', selectedThemeId: 'gone', selectedThemeVariant: 'dark' }, ['system', ...DEFAULTS, 'pichamber-light']],
  ['an old install that kept only the variant', { selectedThemeVariant: 'dark' }, ['dark', ...DEFAULTS, 'pichamber-dark']],
  ['a renamed theme', { useSystemTheme: 'false', selectedThemeId: 'app-dark' }, ['dark', ...DEFAULTS, 'pichamber-dark']],
])('starts from %s', async (_name, stored, expected) => {
  await open(stored);
  expect(state()).toEqual(expected);
});

test('the shown theme is drawn, kept for the next start and saved', async () => {
  await open();
  await settle(() => { shown.setThemeFamily('flexoki-light', 'flexoki-dark'); });
  await settle(() => { shown.setThemeMode('dark'); });
  expect(state()).toEqual(['dark', 'flexoki-light', 'flexoki-dark', 'flexoki-dark']);
  const [light, dark] = ['flexoki-light', 'flexoki-dark'].map((id) => getThemeById(id)!.colors.surface);
  const splash = {
    splashBgLight: light.background, splashFgLight: light.foreground, splashBgDark: dark.background, splashFgDark: dark.foreground,
  };
  const kept = {
    themeMode: 'dark', lightThemeId: 'flexoki-light', darkThemeId: 'flexoki-dark',
    useSystemTheme: 'false', selectedThemeId: 'flexoki-dark', selectedThemeVariant: 'dark', ...splash,
  };
  expect(Object.fromEntries(Object.keys(kept).map((key) => [key, localStorage.getItem(key)]))).toEqual(kept);
  expect(Object.assign({}, ...saved)).toEqual({
    themeId: 'flexoki-dark', themeVariant: 'dark', useSystemTheme: false,
    lightThemeId: 'flexoki-light', darkThemeId: 'flexoki-dark', ...splash,
  });
  const root = document.documentElement;
  expect([root.className.includes('dark'), root.getAttribute('data-theme')]).toEqual([true, 'dark']);
  expect(document.getElementById('pichamber-theme-variables')?.textContent).toContain(`--background: ${dark.background} !important;`);
  expect([...document.querySelectorAll('meta[name="theme-color"]')].some((meta) => meta.getAttribute('content') === dark.background)).toBe(true);
});

test('a family without the variant on screen switches to the one it has', async () => {
  await open({ themeMode: 'dark' });
  await settle(() => { shown.setThemeFamily('flexoki-light', undefined); });
  expect(state()).toEqual(['light', 'flexoki-light', 'pichamber-dark', 'flexoki-light']);
  await settle(() => { shown.setThemeFamily('gone', 'flexoki-light'); });
  expect(state()).toEqual(['light', 'flexoki-light', 'pichamber-dark', 'flexoki-light']);
});

test('follows the system, another tab and the saved settings', async () => {
  await open();
  await settle(() => { for (const tell of systemListeners) tell({ matches: true }); });
  expect(state()).toEqual(['system', ...DEFAULTS, 'pichamber-dark']);

  localStorage.setItem('themeMode', 'light');
  localStorage.setItem('lightThemeId', 'flexoki-light');
  await settle(() => { window.dispatchEvent(Object.assign(new Event('storage'), { key: 'themeMode', storageArea: localStorage })); });
  expect(state()).toEqual(['light', 'flexoki-light', 'pichamber-dark', 'flexoki-light']);

  const sync = (detail: Partial<DesktopSettings>) => settle(() => {
    window.dispatchEvent(new CustomEvent('pichamber:settings-synced', { detail }));
  });
  await sync({ useSystemTheme: false, themeVariant: 'dark', darkThemeId: 'flexoki-dark' });
  expect(state()).toEqual(['dark', 'flexoki-light', 'flexoki-dark', 'flexoki-dark']);
  await sync({ useSystemTheme: true });
  expect(shown.themeMode).toBe('system');
});

test('a custom theme from the server replaces the built-in one with its id; a broken one is left out', async () => {
  const custom = structuredClone(getThemeById('flexoki-dark')!);
  custom.metadata.name = 'Mine';
  serverThemes = [custom, { metadata: { id: 'broken' } }];
  await open({ themeMode: 'dark', darkThemeId: 'flexoki-dark' });
  await settle();
  expect(shown.currentTheme.metadata.name).toBe('Mine');
  expect(shown.availableThemes.filter(({ metadata }) => ['flexoki-dark', 'broken'].includes(metadata.id))).toHaveLength(1);
  expect(shown.customThemesLoading).toBe(false);
});

test('an editor decides what is shown, and the chosen mode stays', async () => {
  await open({ themeMode: 'light' }, { shownVariant: 'dark' });
  expect(state()).toEqual(['light', ...DEFAULTS, 'pichamber-dark']);
  expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  await settle(() => { shown.setThemeFamily('flexoki-light', 'flexoki-dark'); });
  expect(state()).toEqual(['light', 'flexoki-light', 'flexoki-dark', 'flexoki-dark']);
  expect([localStorage.getItem('themeMode'), localStorage.getItem('selectedThemeVariant')]).toEqual(['light', 'light']);
  expect(Object.assign({}, ...saved)).toMatchObject({ themeId: 'flexoki-light', themeVariant: 'light', useSystemTheme: false });
});
