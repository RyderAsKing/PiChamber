import { afterEach, expect, test } from 'bun:test';
import { sanitizeWebSettings } from './settingsSanitizers';
import { materializeAuthoritativeUiSettings } from './settingsFieldSanitizers';
import { applyDesktopUiPreferences } from './settingsStoreSync';
import { useUIStore } from '@/stores/useUIStore';

const storedDir = () => useUIStore.getState().defaultProjectsDir;

afterEach(() => useUIStore.getState().setDefaultProjectsDir(null));

test('takes the default projects folder the server saved', () => {
  applyDesktopUiPreferences(sanitizeWebSettings({ defaultProjectsDir: '~/code' }) ?? {});
  expect(storedDir()).toBe('~/code');
});

test('clears it when the server cleared it or never had one', () => {
  useUIStore.getState().setDefaultProjectsDir('~/code');
  applyDesktopUiPreferences(sanitizeWebSettings({ defaultProjectsDir: null }) ?? {});
  expect(storedDir()).toBeNull();

  useUIStore.getState().setDefaultProjectsDir('~/code');
  applyDesktopUiPreferences(materializeAuthoritativeUiSettings({}));
  expect(storedDir()).toBeNull();
});

test('keeps it when a partial update leaves it out or sends a non-path', () => {
  useUIStore.getState().setDefaultProjectsDir('~/code');
  applyDesktopUiPreferences(sanitizeWebSettings({ defaultProjectsDir: 7, fontSize: 100 }) ?? {});
  expect(storedDir()).toBe('~/code');
});

test('forgets it on a server switch, before the next server answers', () => {
  useUIStore.getState().setDefaultProjectsDir('C:\\source');
  useUIStore.getState().restoreForRuntimeSwitch('another-server');
  expect(storedDir()).toBeNull();
});
