import '@/test-kit/page';
import { describe, expect, test } from 'bun:test';
import { SETTINGS_PAGE_METADATA, getSettingsNavIcon, resolveSettingsSlug } from './metadata';
import { buildSettingsSearchResults } from './search';
import { buildRuntimeContext, isPageAvailable, pageOrder } from '@/components/views/settings/settingsViewHelpers';

const on = (flags: Partial<Parameters<typeof buildSettingsSearchResults>[0]['runtimeCtx']>) => ({
  isWeb: false, isDesktop: false, isMobile: false, isDesktopLocalOrigin: false,
  isMac: false, isWindows: false, isLinux: false, isWindowsArm64: false, ...flags,
});
const places = {
  browser: on({ isWeb: true }),
  'installed web app': on({ isWeb: true, isInstalled: true }),
  'phone browser': on({ isWeb: true, isMobile: true }),
  'phone app': on({ isMobile: true, isCapacitor: true }),
  'desktop app': on({ isDesktop: true, isDesktopLocalOrigin: true, isMac: true }),
  'desktop app on another server': on({ isDesktop: true, isWindows: true }),
};
type Place = keyof typeof places;
const everywhere = Object.keys(places) as Place[];
const search = (query: string, place: Place = 'desktop app') => buildSettingsSearchResults({ query, runtimeCtx: places[place] }).map(({ id }) => id);

test('every page people can open has its place in the list and its own icon', () => {
  const shown = SETTINGS_PAGE_METADATA.filter((page) => page.slug !== 'home' && everywhere.some((place) => isPageAvailable(page, places[place])));
  expect(pageOrder.filter((slug) => shown.some((page) => page.slug === slug)).length).toBe(shown.length);
  for (const page of shown) expect([page.slug, getSettingsNavIcon(page.slug)]).not.toEqual([page.slug, 'robot-2']);
});

test.each<[string, Place[]]>([
  ['remote-access', ['browser', 'installed web app', 'desktop app', 'desktop app on another server']],
  ['servers', ['phone app', 'desktop app', 'desktop app on another server']],
  ['appearance', everywhere],
])('the page %s is shown in: %p', (slug, shownIn) => {
  const page = SETTINGS_PAGE_METADATA.find((one) => one.slug === slug)!;
  expect(everywhere.filter((place) => isPageAvailable(page, places[place]))).toEqual(shownIn);
});

test('the phone app is told apart from a phone browser', () => {
  expect(buildRuntimeContext(false, true, true)).toMatchObject({ isMobile: true, isCapacitor: true });
  expect(buildRuntimeContext(false, true)).toMatchObject({ isMobile: true, isCapacitor: false });
});

test('an installed web app is told apart from a browser tab', () => {
  const { matchMedia } = window;
  expect(buildRuntimeContext(false, false).isInstalled).toBe(false);
  window.matchMedia = ((query: string) => ({ matches: query === '(display-mode: standalone)' })) as never;
  expect(buildRuntimeContext(false, false).isInstalled).toBe(true);
  window.matchMedia = matchMedia;
});

test.each([
  ['prompt-templates', 'prompt-templates'], [' Servers ', 'servers'],
  ['remote-instances', 'remote-access'], ['skills', 'skills.installed'], ['git-identities', 'git'],
  ['no-such-page', 'home'], ['', 'home'], [null, 'home'],
])('the address %p opens %s', (address, slug) => {
  expect(resolveSettingsSlug(address)).toBe(slug as never);
});

describe('search', () => {
  test.each([
    ['word wrap', 'appearance.wrap-lines-by-default'], ['line wrap', 'appearance.wrap-lines-by-default'],
    ['unfocused', 'appearance.pause-animations'],
    ['steering', 'chat.follow-up-behavior'], ['queue', 'chat.follow-up-behavior'],
    ['create snippet', 'snippets.create'], ['create prompt template', 'prompt-templates.create'],
    ['desktop ui password', 'sessions.desktop-ui-password'], ['lan access', 'sessions.desktop-lan-access'],
    ['pair qr', 'remote-access.client-auth'], ['tailscale', 'remote-access.tailscale'], ['import link', 'servers.direct-hosts'],
    ['webhook', 'notifications.webhook'], ['ntfy', 'notifications.webhook'], ['gotify', 'notifications.webhook'],
  ])('%s finds %s', (query, id) => {
    expect(search(`  ${query.toUpperCase()}`)).toContain(id);
  });

  test('every word has to match, and nothing typed finds nothing', () => {
    expect(search('tailscale snippet')).toEqual([]);
    expect(search(' ')).toEqual([]);
    expect(buildSettingsSearchResults({ query: 'password', runtimeCtx: places['desktop app'], visiblePageSlugs: ['git'] })).toEqual([]);
  });

  test.each<[string, string, Place[]]>([
    ['update channel', 'about.desktop-update-channel', ['desktop app', 'desktop app on another server']],
    ['update channel', 'about.server-update-channel', ['browser', 'installed web app', 'phone browser', 'phone app', 'desktop app on another server']],
    ['update channel', 'about.app-update-channel', ['phone app']],
    ['import link', 'servers.direct-hosts', ['phone app', 'desktop app', 'desktop app on another server']],
    ['desktop ui password', 'sessions.desktop-ui-password', ['desktop app']],
    ['dock badge', 'appearance.dock-badge', ['desktop app']],
    ['install app name', 'appearance.pwa-install-name', ['browser', 'phone browser']],
    ['mobile keyboard', 'appearance.mobile-keyboard-mode', ['phone browser']],
    ['unfocused', 'appearance.pause-animations', everywhere],
    ['webhook', 'notifications.webhook', everywhere],
  ])('%s finds %s only in: %p', (query, id, foundIn) => {
    expect(everywhere.filter((place) => search(query, place).includes(id))).toEqual(foundIn);
  });
});
