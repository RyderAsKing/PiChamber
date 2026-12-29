import { afterEach, beforeEach, expect, test } from 'bun:test';
import { holdWaitsFrom, pass, pendingWaits } from '@/test-kit/clock';
import { mount, mountHook, settle } from '@/test-kit/page';

import { AgentThinkingLoader } from './AgentThinkingLoader';
import { useDurationTickerNow } from '@/hooks/useDurationTicker';
import { setMotionPaused } from '@/lib/motionPause';

// Live tenths step every 100 ms and paused seconds every 1000 ms, so waits from
// 50 ms up happen only when the test says so.
holdWaitsFrom(50);

beforeEach(() => {
  setMotionPaused(false);
});

afterEach(() => {
  setMotionPaused(false);
});

test.each<[string, number | null | undefined, RegExp]>([
  ['counts from when Pi started, not from when it was drawn', -65_000, /^Working1m \d/],
  ['counts from now without a start', undefined, /^Working0\.\ds$/],
  ['claims no time while the start is not known yet', null, /^Working$/],
])('%s', async (_, offset, said) => {
  const startedAt = typeof offset === 'number' ? Date.now() + offset : offset;
  const page = await mount(<AgentThinkingLoader text="Working" startedAt={startedAt} />);
  // Once: the shimmer over the label is not text.
  expect(page.text()).toMatch(said);
});

test('while paused, shows whole seconds without tenths', async () => {
  const page = await mount(<AgentThinkingLoader text="Working" startedAt={Date.now() - 8_400} />);
  expect(page.text()).toBe('Working8.4s');

  await settle(() => setMotionPaused(true));
  expect(page.text()).toBe('Working8s');
});

test('while paused past a minute, shows whole seconds without tenths', async () => {
  await settle(() => setMotionPaused(true));
  const page = await mount(<AgentThinkingLoader text="Working" startedAt={Date.now() - 65_400} />);
  expect(page.text()).toBe('Working1m 5s');
});

test('while paused, half a second does not change the elapsed value', async () => {
  const page = await mount(<AgentThinkingLoader text="Working" startedAt={Date.now() - 8_900} />);
  expect(page.text()).toBe('Working8.9s');

  await settle(() => setMotionPaused(true));
  expect(page.text()).toBe('Working8s');

  await pass(500);
  expect(page.text()).toBe('Working8s');
});

test('while paused, ten 100 ms steps redraw the elapsed value only once, on the one-second tick', async () => {
  const page = await mount(<AgentThinkingLoader text="Working" startedAt={Date.now() - 8_900} />);
  await settle(() => setMotionPaused(true));
  expect(page.text()).toBe('Working8s');

  const seen: string[] = [];
  for (let step = 0; step < 12; step += 1) {
    await pass(100);
    seen.push(page.text());
  }
  // The 1000 ms tick is the tenth step; the first nine leave the page as it was.
  expect(seen.slice(0, 9)).toEqual(Array(9).fill('Working8s'));
  expect(seen.slice(9)).toEqual(Array(3).fill('Working9s'));
});

test('while paused, shares the one 1000 ms duration channel with other live counters', async () => {
  const at = Date.now();
  const page = await mount(<AgentThinkingLoader text="Working" startedAt={at - 8_900} />);
  await settle(() => setMotionPaused(true));
  expect(page.text()).toBe('Working8s');

  const beforeProbe = pendingWaits();
  const probe = await mountHook(() => useDurationTickerNow(true, 1000), undefined);
  // Joining the already-running 1000 ms channel adds no timer of its own.
  expect(pendingWaits()).toBe(beforeProbe);
  expect(probe.current).toBe(at);

  await pass(1000);
  expect([probe.current, page.text()]).toEqual([at + 1000, 'Working9s']);

  await probe.unmount();
  await page.unmount();
  expect(pendingWaits()).toBe(0);
});

test('unpausing restores tenths and the quick updates', async () => {
  const page = await mount(<AgentThinkingLoader text="Working" startedAt={Date.now() - 8_400} />);
  expect(page.text()).toBe('Working8.4s');

  await settle(() => setMotionPaused(true));
  expect(page.text()).toBe('Working8s');
  await pass(500);
  expect(page.text()).toBe('Working8s');

  await settle(() => setMotionPaused(false));
  expect(page.text()).toBe('Working8.9s');

  await pass(100);
  expect(page.text()).toBe('Working9.0s');
  await pass(100);
  expect(page.text()).toBe('Working9.1s');

  await page.unmount();
  expect(pendingWaits()).toBe(0);
});
