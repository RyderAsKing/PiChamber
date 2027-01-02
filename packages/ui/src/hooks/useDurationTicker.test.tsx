import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { pass, pendingWaits } from '@/test-kit/clock';
import { mountHook, settle } from '@/test-kit/page';

import { useDurationTickerNow, usePausedThrottledValue } from '@/hooks/useDurationTicker';
import { setMotionPaused } from '@/lib/motionPause';

beforeEach(() => {
  setMotionPaused(false);
});

afterEach(() => {
  setMotionPaused(false);
});

describe('holding values still while motion is paused', () => {
  test('passes the live value through while not paused, with no timer', async () => {
    const probe = await mountHook(({ value }) => usePausedThrottledValue(value, 3000), { value: 'first' });
    expect(probe.current).toBe('first');
    expect(pendingWaits()).toBe(0);

    await probe.rerender({ value: 'second' });
    expect(probe.current).toBe('second');
    expect(pendingWaits()).toBe(0);

    await probe.unmount();
    expect(pendingWaits()).toBe(0);
  });

  test('while paused, snapshots the value current at the pause and flushes it every third one-second tick', async () => {
    const probe = await mountHook(({ value }) => usePausedThrottledValue(value, 3000), { value: 'a' });
    await probe.rerender({ value: 'b' });
    expect(probe.current).toBe('b');

    await settle(() => setMotionPaused(true));
    expect(probe.current).toBe('b');
    expect(pendingWaits()).toBe(1);

    await probe.rerender({ value: 'c' });
    expect(probe.current).toBe('b');

    await pass(2000);
    expect(probe.current).toBe('b');

    await pass(999);
    expect(probe.current).toBe('b');

    await pass(1);
    expect(probe.current).toBe('c');

    await probe.unmount();
    expect(pendingWaits()).toBe(0);
  });

  test('a one-second cadence flushes on every one-second tick', async () => {
    await settle(() => setMotionPaused(true));
    const probe = await mountHook(({ value }) => usePausedThrottledValue(value, 1000), { value: 'a' });
    expect(probe.current).toBe('a');
    expect(pendingWaits()).toBe(1);

    await probe.rerender({ value: 'b' });
    expect(probe.current).toBe('a');

    await pass(999);
    expect(probe.current).toBe('a');

    await pass(1);
    expect(probe.current).toBe('b');

    await probe.rerender({ value: 'c' });
    expect(probe.current).toBe('b');

    await pass(1000);
    expect(probe.current).toBe('c');

    await probe.unmount();
    expect(pendingWaits()).toBe(0);
  });

  test('does not show a stale value at the pause transition, and catches up live on unpause', async () => {
    const probe = await mountHook(({ value }) => usePausedThrottledValue(value, 1000), { value: 'a' });
    await probe.rerender({ value: 'b' });
    expect(probe.current).toBe('b');

    await settle(() => setMotionPaused(true));
    expect(probe.current).toBe('b');

    await probe.rerender({ value: 'c' });
    expect(probe.current).toBe('b');

    await pass(1000);
    expect(probe.current).toBe('c');

    await probe.rerender({ value: 'd' });
    expect(probe.current).toBe('c');

    await settle(() => setMotionPaused(false));
    expect(probe.current).toBe('d');
    expect(pendingWaits()).toBe(0);

    await probe.rerender({ value: 'e' });
    expect(probe.current).toBe('e');

    await probe.unmount();
  });

  test('under StrictMode, a paused value still keeps one shared timer and flushes on its cadence', async () => {
    await settle(() => setMotionPaused(true));
    const probe = await mountHook(({ value }) => usePausedThrottledValue(value, 3000), { value: 'a' }, { strict: true });
    expect(probe.current).toBe('a');
    expect(pendingWaits()).toBe(1);

    await probe.rerender({ value: 'b' });
    expect(probe.current).toBe('a');

    await pass(2000);
    expect(probe.current).toBe('a');
    await pass(999);
    expect(probe.current).toBe('a');
    await pass(1);
    expect(probe.current).toBe('b');
    expect(pendingWaits()).toBe(1);

    await probe.unmount();
    expect(pendingWaits()).toBe(0);
  });

  test('under StrictMode, a live value passes through with no timer', async () => {
    const probe = await mountHook(({ value }) => usePausedThrottledValue(value, 3000), { value: 'a' }, { strict: true });
    expect(probe.current).toBe('a');
    expect(pendingWaits()).toBe(0);

    await probe.rerender({ value: 'b' });
    expect(probe.current).toBe('b');
    expect(pendingWaits()).toBe(0);

    await probe.unmount();
    expect(pendingWaits()).toBe(0);
  });

  test('every paused reader shares the one 1000 ms ticker with live duration counters and flushes in the same pass', async () => {
    const at = Date.now();
    await settle(() => setMotionPaused(true));

    const first = await mountHook(({ value }) => usePausedThrottledValue(value, 1000), { value: 'a' });
    expect(pendingWaits()).toBe(1);

    const clockProbe = await mountHook(() => useDurationTickerNow(true, 1000), undefined);
    expect(pendingWaits()).toBe(1);
    expect(clockProbe.current).toBe(at);

    const second = await mountHook(({ value }) => usePausedThrottledValue(value, 3000), { value: 'x' });
    expect(pendingWaits()).toBe(1);

    await first.rerender({ value: 'b' });
    await second.rerender({ value: 'y' });
    expect([first.current, second.current]).toEqual(['a', 'x']);

    await pass(1000);
    expect([first.current, clockProbe.current]).toEqual(['b', at + 1000]);
    expect(second.current).toBe('x');

    await pass(2000);
    expect([first.current, second.current, clockProbe.current]).toEqual(['b', 'y', at + 3000]);

    // The channel timer lives until the last subscriber leaves.
    await first.unmount();
    expect(pendingWaits()).toBe(1);
    await second.unmount();
    expect(pendingWaits()).toBe(1);
    await clockProbe.unmount();
    expect(pendingWaits()).toBe(0);
  });
});
