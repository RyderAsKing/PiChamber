import { afterEach, beforeEach, expect, test } from 'bun:test';
import { holdWaitsFrom, pass } from '@/test-kit/clock';
import { setGlobal, settle, until } from '@/test-kit/page';
import { claimTabStorage, TAB_CLIENT_ID_KEY, TERMINAL_TABS_KEY } from './tabStorage';

// The wait for an answer is moved by hand.
holdWaitsFrom(300);

const OWN = { [TERMINAL_TABS_KEY]: 'shells', [TAB_CLIENT_ID_KEY]: 'tab-1' };
const kept = () => Object.fromEntries(Object.keys(OWN).map((key) => [key, sessionStorage.getItem(key)]));
const nothing = { [TERMINAL_TABS_KEY]: null, [TAB_CLIENT_ID_KEY]: null };

/** Opens a page on the storage as it is, as a duplicate does on its copy. */
const open = () => {
  const page = { ready: false };
  void claimTabStorage().then(() => { page.ready = true; });
  return page;
};

beforeEach(() => {
  sessionStorage.clear();
  for (const [key, value] of Object.entries(OWN)) sessionStorage.setItem(key, value);
});
afterEach(() => { window.dispatchEvent(new Event('pagehide')); });

test('a new tab and a reloaded one keep their storage and do not wait', async () => {
  const first = open();
  await settle();
  expect([first.ready, kept()]).toEqual([true, OWN]);
  window.dispatchEvent(new Event('pagehide'));
  const reloaded = open();
  await settle();
  expect([reloaded.ready, kept()]).toEqual([true, OWN]);
});

test('a duplicated tab leaves the terminals to the tab that is still open', async () => {
  open();
  await settle();
  const copy = open();
  await until(() => copy.ready);
  expect(kept()).toEqual(nothing);
});

test('a tab restored after a crash gets its terminals back', async () => {
  sessionStorage.setItem('pichamber.open-page', 'crashed');
  const page = open();
  await pass(299);
  expect(page.ready).toBe(false);
  await pass(1);
  expect([page.ready, kept()]).toEqual([true, OWN]);
});

test('a page back from the browser cache is open again', async () => {
  open();
  await settle();
  window.dispatchEvent(new Event('pagehide'));
  window.dispatchEvent(new Event('pageshow'));
  const copy = open();
  await until(() => copy.ready);
  expect(kept()).toEqual(nothing);
});

test('a browser that refuses the channel starts as before', async () => {
  setGlobal('BroadcastChannel', class { constructor() { throw new DOMException('Denied', 'SecurityError'); } });
  sessionStorage.setItem('pichamber.open-page', 'other');
  const page = open();
  await settle();
  expect([page.ready, kept()]).toEqual([true, OWN]);
});
