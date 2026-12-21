import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mount, setGlobal, settle } from '@/test-kit/page';

let listeners: Array<() => void>;
let minimized = 0;
mock.module('@capacitor/app', () => ({
  App: {
    addListener: async (_event: string, listener: () => void) => {
      listeners.push(listener);
      return { remove: async () => {} };
    },
    minimizeApp: async () => { minimized += 1; },
  },
}));
mock.module('./mobileQrScan', () => ({ restoreAndroidWebViewBackground: async () => {} }));

const { uninstallNativeAndroidBackButtonListenerForTests, useNativeAndroidBackButton } = await import('./mobileNativeChrome');
const { MobileQrScannerOverlay } = await import('./MobileQrScannerOverlay');

const onPhone = (native: boolean) => setGlobal('Capacitor', { isNativePlatform: () => native });
/** Presses the phone's back button, and says which layers heard it or that the app was left. */
let heard: string[];
const goBack = async () => {
  heard = [];
  minimized = 0;
  await settle(() => listeners.forEach((listener) => listener()));
  return minimized ? [...heard, 'leaves the app'] : heard;
};
const Layer = ({ name, back }: { name: string; back: 'closes' | 'passes' | 'crashes' }) => {
  useNativeAndroidBackButton(() => {
    heard.push(name);
    if (back === 'crashes') throw new Error('boom');
    return back === 'closes';
  });
  return null;
};

beforeEach(() => {
  listeners = [];
  onPhone(true);
});
afterEach(uninstallNativeAndroidBackButtonListenerForTests);

test('back goes to the newest layer first, then down until one takes it, else leaves the app', async () => {
  const page = await mount([<Layer key="1" name="page" back="passes" />, <Layer key="2" name="sheet" back="closes" />, <Layer key="3" name="menu" back="closes" />]);
  await settle();
  expect(await goBack()).toEqual(['menu']);

  await page.render([<Layer key="1" name="page" back="passes" />, <Layer key="2" name="sheet" back="closes" />, <Layer key="3" name="menu" back="passes" />]);
  expect(await goBack()).toEqual(['menu', 'sheet']);

  await page.render([<Layer key="1" name="page" back="passes" />, <Layer key="2" name="sheet" back="crashes" />]);
  expect(await goBack()).toEqual(['sheet', 'page', 'leaves the app']);

  await page.render([]);
  expect(await goBack()).toEqual(['leaves the app']);
  // Every press above was heard through one listener on the phone.
  expect(listeners).toHaveLength(1);
});

test('back closes the QR scanner', async () => {
  let open = true;
  const page = await mount(<MobileQrScannerOverlay onCancel={() => { open = false; }} />);
  await settle();
  expect(await goBack()).toEqual([]);
  expect(open).toBe(false);
  await page.render(null);
  expect(await goBack()).toEqual(['leaves the app']);
});

test('in a browser nothing listens', async () => {
  onPhone(false);
  await mount(<Layer name="page" back="closes" />);
  await settle();
  expect(listeners).toEqual([]);
});
