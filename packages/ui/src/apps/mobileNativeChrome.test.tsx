import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mount, mountHook, setGlobal, settle } from '@/test-kit/page';
import { holdWaitsFrom, pass } from '@/test-kit/clock';

holdWaitsFrom(100);

/** The phone's side: what listens to each event, and what the app asked of it. */
type Listener = (detail?: unknown) => void;
let listeners: Map<string, Set<Listener>>;
let bar: string[] = [];
const listen = async (event: string, listener: Listener) => {
  const all = listeners.get(event) ?? new Set();
  listeners.set(event, all.add(listener));
  return { remove: async () => { all.delete(listener); } };
};
const phone = (event: string, detail?: unknown) => settle(() => { listeners.get(event)?.forEach((listener) => listener(detail)); });
let minimized = 0;
mock.module('@capacitor/app', () => ({ App: { addListener: listen, minimizeApp: async () => { minimized += 1; } } }));
mock.module('@capacitor/keyboard', () => ({ Keyboard: { addListener: listen, setAccessoryBarVisible: async () => {} } }));
mock.module('@capacitor/status-bar', () => ({
  Style: { Default: 'default', Dark: 'light text', Light: 'dark text' },
  StatusBar: {
    setStyle: async ({ style }: { style: string }) => { bar.push(style); },
    setOverlaysWebView: async ({ overlay }: { overlay: boolean }) => { bar.push(overlay ? 'over the page' : 'above the page'); },
    setBackgroundColor: async ({ color }: { color: string }) => { bar.push(color); },
    show: async () => {},
  },
}));
mock.module('./mobileQrScan', () => ({ restoreAndroidWebViewBackground: async () => {} }));

const {
  uninstallNativeAndroidBackButtonListenerForTests, useNativeAndroidBackButton, useNativeMobileChrome, useNativeMobileLifecycle,
} = await import('./mobileNativeChrome');
const { MobileQrScannerOverlay } = await import('./MobileQrScannerOverlay');

const onPhone = (native: boolean, platform = 'ios') => setGlobal('Capacitor', { isNativePlatform: () => native, getPlatform: () => platform });
/** Presses the phone's back button, and says which layers heard it or that the app was left. */
let heard: string[];
const goBack = async () => {
  heard = [];
  minimized = 0;
  await phone('backButton');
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
  listeners = new Map();
  bar = [];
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
  expect(listeners.get('backButton')?.size).toBe(1);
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
  expect(listeners.size).toBe(0);
});

const root = document.documentElement;
const height = (name: string) => root.style.getPropertyValue(name);
const isUp = () => root.classList.contains('oc-keyboard-open');
/** The chat screen in the native app, with 34 px of safe area under the composer. */
const openChat = async () => {
  const page = await mount(<div className="oc-mobile-app-shell" style={{ paddingBottom: '34px' }}>
    <h1 className="oc-draft-center">What next?</h1>
    <div className="oc-mobile-composer"><textarea title="Message" /><button>Send</button><input title="Search" /></div>
  </div>);
  const { unmount } = await mountHook(useNativeMobileChrome, undefined);
  await settle();
  const [composer] = page.select('.oc-mobile-composer');
  const [title] = page.select('.oc-draft-center');
  return { ...page, leave: unmount, moved: () => [composer.style.transform, title.style.transform] };
};
const events: string[] = [];
for (const type of ['oc:keyboard-anim', 'oc:keyboard-settled']) window.addEventListener(type, () => { events.push(type.slice(12)); });

test('on iOS the composer slides with the keyboard, and the shell takes its height once, when the slide ends', async () => {
  const chat = await openChat();
  events.length = 0;
  await phone('keyboardWillShow', { keyboardHeight: 334 });
  expect(chat.moved()).toEqual(['translateY(-300px)', 'translateY(-150px)']);
  expect(height('--oc-kb-layout')).toBe('');
  expect(height('--oc-kb-scroll-inset')).toBe('300px');
  await pass(270);
  expect(chat.moved()).toEqual(['', '']);
  expect(height('--oc-kb-layout')).toBe('334px');
  expect(events).toEqual(['settled', 'anim', 'settled']);

  await phone('keyboardWillHide');
  expect(height('--oc-kb-layout')).toBe('0px');
  expect(chat.moved()).toEqual(['translateY(0px)', 'translateY(0px)']);
  await pass(220);
  expect(chat.moved()).toEqual(['', '']);
  expect(isUp()).toBe(false);
});

test('a keyboard that only changes size moves the composer by the difference', async () => {
  const chat = await openChat();
  await phone('keyboardWillShow', { keyboardHeight: 334 });
  await pass(270);
  await phone('keyboardWillShow', { keyboardHeight: 394 });
  expect(chat.moved()[0]).toBe('translateY(-60px)');
  await pass(270);
  expect(height('--oc-kb-layout')).toBe('394px');
});

test('a keyboard sent away while it still rises never gives the shell its height', async () => {
  await openChat();
  await phone('keyboardWillShow', { keyboardHeight: 334 });
  await pass(100);
  await phone('keyboardWillHide');
  await pass(1000);
  expect(height('--oc-kb-layout')).toBe('0px');
  expect(isUp()).toBe(false);
});

test('the composer goes down as soon as its field loses the focus, unless another field takes it', async () => {
  const chat = await openChat();
  chat.find('Message').focus();
  await phone('keyboardWillShow', { keyboardHeight: 334 });
  await pass(270);
  await settle(() => chat.find('Search').focus());
  expect(isUp()).toBe(true);
  await settle(() => chat.find('Search').blur());
  expect(isUp()).toBe(false);
});

test('Android resizes the window itself, so the page only learns that the keyboard is up', async () => {
  onPhone(true, 'android');
  const chat = await openChat();
  await phone('keyboardWillShow', { keyboardHeight: 334 });
  expect([isUp(), ...chat.moved(), height('--oc-kb-layout')]).toEqual([true, undefined, undefined, ''] as never);
  await phone('keyboardWillHide');
  expect(isUp()).toBe(false);
});

test('leaving puts the page back and hears nothing more from the phone', async () => {
  const chat = await openChat();
  await phone('keyboardWillShow', { keyboardHeight: 334 });
  await chat.leave();
  expect(root.className).toBe('');
  expect(height('--oc-keyboard-inset')).toBe('');
  await phone('keyboardWillShow', { keyboardHeight: 334 });
  expect(isUp()).toBe(false);
});

test.each([
  ['ios', ['default', 'over the page']],
  ['android', ['above the page', '#fffdf4', 'dark text']],
])('the status bar on %s is set at the start, a moment later, and on the way back', async (platform, look) => {
  onPhone(true, platform);
  await openChat();
  expect(bar).toEqual(look);
  await pass(400);
  expect(bar).toEqual([...look, ...look]);
  await phone('appStateChange', { isActive: false });
  await phone('appStateChange', { isActive: true });
  expect(bar).toEqual([...look, ...look, ...look]);
});

test('coming back from the background is heard once, from whichever signal comes first', async () => {
  let resumes = 0;
  await mountHook(useNativeMobileLifecycle, () => { resumes += 1; });
  await settle();
  const setVisible = (visible: boolean) => settle(() => {
    Object.assign(document, { visibilityState: visible ? 'visible' : 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await phone('appStateChange', { isActive: true });
  expect(resumes).toBe(0);
  await phone('appStateChange', { isActive: false });
  await setVisible(false);
  await setVisible(true);
  await phone('resume');
  await phone('appStateChange', { isActive: true });
  expect(resumes).toBe(1);
  await phone('appStateChange', { isActive: false });
  await phone('resume');
  expect(resumes).toBe(2);
});
