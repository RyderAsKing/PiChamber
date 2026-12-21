import { beforeEach, expect, test } from 'bun:test';
import { deferred, mountHook, settle } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';

import { switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { useConfigStoreReconciliation } from './useConfigStoreReconciliation';

let attempts: number;
let attempt: () => Promise<void>;
const lost = { connection: 'ready', isInitialized: true, isConnected: false };
const start = (state = lost, options = {}) => mountHook(useConfigStoreReconciliation, {
  ...state,
  initializeApp: () => { attempts += 1; return attempt(); },
}, options);
const setVisible = (visible: boolean) => {
  Object.assign(document, { visibilityState: visible ? 'visible' : 'hidden' });
  return settle(() => document.dispatchEvent(new Event('visibilitychange')));
};

beforeEach(async () => {
  attempts = 0;
  attempt = async () => { throw new Error('still waking'); };
  await setVisible(true);
});

test.each([
  ['Pi answers but the app thinks it is offline', lost, 1],
  ['the app never finished starting', { ...lost, isInitialized: false, isConnected: true }, 1],
  ['all is well', { ...lost, isConnected: true }, 0],
  ['Pi does not answer either', { ...lost, connection: 'reconnecting' }, 0],
])('the app starts itself again only when it should: %s', async (_state, state, expected) => {
  await start(state);
  expect(attempts).toBe(expected);
});

test('attempts wait 2, 4, 8, 16, then 30 seconds, stop once connected, and start over at 2', async () => {
  const hook = await start();
  for (const [index, wait] of [2, 4, 8, 16, 30, 30].entries()) {
    await pass(wait * 1000 - 1);
    expect(attempts).toBe(index + 1);
    await pass(1);
    expect(attempts).toBe(index + 2);
  }
  await hook.rerender({ isConnected: true });
  await pass(60_000);
  expect(attempts).toBe(7);

  await hook.rerender({ isConnected: false });
  await pass(2000);
  expect(attempts).toBe(9);
});

test('losing Pi drops the wait; another server starts it over', async () => {
  const hook = await start();
  await hook.rerender({ connection: 'reconnecting' });
  await pass(60_000);
  expect(attempts).toBe(1);

  await hook.rerender({ connection: 'ready' });
  await pass(2000);
  expect(attempts).toBe(3);
  await settle(() => switchRuntimeEndpoint({ apiBaseUrl: 'https://other.example', runtimeKey: 'other' }));
  await pass(2000);
  expect(attempts).toBe(5);
});

test('nothing runs while hidden; coming back or online tries at once', async () => {
  await start();
  await setVisible(false);
  await pass(60_000);
  await settle(() => window.dispatchEvent(new Event('online')));
  expect(attempts).toBe(1);
  await setVisible(true);
  expect(attempts).toBe(2);
  await settle(() => window.dispatchEvent(new Event('online')));
  expect(attempts).toBe(3);
});

test('one attempt runs at a time, and none after the app closes', async () => {
  const running = deferred();
  attempt = () => running.promise;
  const hook = await start(lost, { strict: true });
  const first = attempts;
  await settle(() => window.dispatchEvent(new Event('online')));
  expect(attempts).toBe(first);
  await hook.unmount();
  await settle(() => running.resolve());
  await pass(60_000);
  await settle(() => window.dispatchEvent(new Event('online')));
  expect(attempts).toBe(first);
});
