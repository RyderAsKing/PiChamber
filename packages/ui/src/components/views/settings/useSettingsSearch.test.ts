import { PageElement } from '@/test-kit/dom';
import { mountHook, setGlobal, settle, until } from '@/test-kit/page';
import { afterEach, expect, test } from 'bun:test';
import { PI_CUSTOM_PROVIDER_SELECTION, usePiProviderSelectionStore } from '@/lib/pi/provider-selection';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useUIStore } from '@/stores/useUIStore';
import { useSettingsSearch } from './useSettingsSearch';

let pageChanged = () => {};
setGlobal('MutationObserver', class {
  constructor(callback: () => void) { pageChanged = callback; }
  observe() {}
  disconnect() { pageChanged = () => {}; }
});

afterEach(() => {
  useUIStore.setState({ settingsProjectsSelectedId: null });
  usePiProviderSelectionStore.setState({ selectedProviderId: null });
});

const search = async () => {
  const container = document.createElement('div');
  const hook = await mountHook(useSettingsSearch, {
    runtimeCtx: {
      isWeb: true, isDesktop: false, isMobile: false, isDesktopLocalOrigin: false,
      isMac: false, isWindows: false, isLinux: true, isWindowsArm64: false,
    },
    openPage: () => {},
    isMobile: false,
    setMobileStage: () => {},
    containerRef: { current: container },
    settingsSlug: 'appearance' as const,
  });
  return {
    open: async (query: string, id: string) => {
      await settle(() => hook.current.setSettingsSearchQuery(query));
      const result = hook.current.settingsSearchResults.find((entry) => entry.id === id);
      if (!result) throw new Error(`${query} does not find ${id}`);
      await settle(() => hook.current.openSearchResult(result));
    },
    show: async (id: string) => {
      const setting = document.createElement('div');
      setting.setAttribute('data-settings-item', id);
      container.appendChild(setting);
      await settle(pageChanged);
      return setting as unknown as PageElement;
    },
  };
};

const highlighted = (setting: PageElement) => setting.getAttribute('data-settings-search-highlight') === 'true';

test('a result goes to its setting when the page shows it only after loading', async () => {
  const { open, show } = await search();
  await open('small model', 'sessions.small-model');
  expect(highlighted(await show('sessions.default-model'))).toBe(false);
  expect(highlighted(await show('sessions.small-model'))).toBe(true);
});

test('a setting that does not show now leads to the one that turns it on', async () => {
  const { open, show } = await search();
  await open('tailscale', 'remote-access.tailscale-port');
  const tailscale = await show('remote-access.tailscale');
  expect(highlighted(tailscale)).toBe(false);
  await settle(3_000);
  await until(() => highlighted(tailscale));
  expect(highlighted(tailscale)).toBe(true);
});

test('a result opens the project or provider form its setting is on', async () => {
  useProjectsStore.setState({ activeProjectId: 'acme' });
  const { open } = await search();
  await open('sandbox', 'projects.sandbox');
  expect(useUIStore.getState().settingsProjectsSelectedId).toBe('acme');
  await open('sandbox', 'projects.sandbox-default-hosts');
  expect(useUIStore.getState().settingsProjectsSelectedId).toBeNull();
  await open('custom provider', 'providers.custom');
  expect(usePiProviderSelectionStore.getState().selectedProviderId).toBe(PI_CUSTOM_PROVIDER_SELECTION);
});
