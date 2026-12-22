import { settle } from '@/test-kit/page';
import { holdWaitsFrom, pass } from '@/test-kit/clock';
import { expect, test } from 'bun:test';
import { switchRuntimeEndpoint } from '@/lib/runtime-switch';

holdWaitsFrom(800);
let answer: unknown = null;
const asked: unknown[] = [];
Object.assign(window, {
  __PICHAMBER_ELECTRON__: { runtime: 'electron' },
  __PICHAMBER_PLATFORM__: 'win32',
  __PICHAMBER_DESKTOP__: { invoke: async (_: string, args: { force?: boolean }) => { asked.push(args.force ?? false); return answer; } },
});
localStorage.setItem('openInAppId', 'zed');
await settle(() => switchRuntimeEndpoint({ apiBaseUrl: 'http://127.0.0.1:4020', runtimeKey: 'local' }));
const { useOpenInAppsStore } = await import('./useOpenInAppsStore');
const store = () => useOpenInAppsStore.getState();
const labels = () => store().availableApps.map((app) => app.label);

test('asks again until the first scan of the computer is in, then only when told to', async () => {
  expect([store().selectedAppId, labels()]).toEqual(['zed', ['Explorer', 'Terminal']]);

  answer = { apps: [], hasCache: false, isCacheStale: true };
  await settle(() => store().initialize());
  expect([labels(), store().isScanning, store().isCacheStale]).toEqual([['Explorer', 'Terminal'], true, false]);

  answer = { apps: [{ name: 'Zed', iconDataUrl: 'data:zed' }], hasCache: true, isCacheStale: true };
  await pass(800);
  expect([labels(), store().isScanning, store().isCacheStale]).toEqual([['Explorer', 'Terminal', 'Zed'], false, true]);
  expect(store().availableApps[2].iconDataUrl).toBe('data:zed');

  await settle(() => { window.dispatchEvent(new CustomEvent('pichamber:installed-apps-updated', { detail: [{ name: 'Kiro' }] })); });
  expect([labels(), store().isCacheStale]).toEqual([['Explorer', 'Terminal', 'Kiro'], false]);

  await pass(10_000);
  await settle(() => store().loadInstalledApps());
  expect(asked).toEqual([false, false]);
  await settle(() => store().loadInstalledApps(true));
  expect([asked.at(-1), labels()]).toEqual([true, ['Explorer', 'Terminal', 'Zed']]);
});

test('an app chosen here or on another device is kept; an unknown one is not', async () => {
  await settle(() => { void store().selectApp('kiro'); void store().selectApp('gone'); });
  expect([store().selectedAppId, localStorage.getItem('openInAppId')]).toEqual(['kiro', 'kiro']);
  const sync = (openInAppId: string) => settle(() => {
    window.dispatchEvent(new CustomEvent('pichamber:settings-synced', { detail: { openInAppId } }));
  });
  await sync('gone');
  expect(store().selectedAppId).toBe('kiro');
  await sync('xcode');
  expect(store().selectedAppId).toBe('xcode');
});
