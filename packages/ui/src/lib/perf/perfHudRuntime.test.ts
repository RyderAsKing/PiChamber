import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { resetStreamPerf, streamPerfCount } from '@/stores/utils/streamDebug';
import { setPerfHudEnabled } from './perfFlags';
import { startPerfHudRuntime } from './perfHudRuntime';
import type { PerfHudSnapshot } from './perfHudStats';

const originalWindow = (globalThis as { window?: unknown }).window;
let frame: FrameRequestCallback | null = null;

beforeEach(() => {
  frame = null;
  (globalThis as { window: unknown }).window = {
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      frame = callback;
      return 1;
    },
    cancelAnimationFrame: () => undefined,
  };
});

afterEach(() => {
  setPerfHudEnabled(false);
  resetStreamPerf();
  (globalThis as { window: unknown }).window = originalWindow;
});

describe('perf HUD runtime', () => {
  test('shows what was counted since the overlay was turned on, and nothing after it stops', () => {
    streamPerfCount('ui.message_list.render');
    setPerfHudEnabled(true);
    streamPerfCount('ui.header.render');
    const shown: PerfHudSnapshot[] = [];
    const runtime = startPerfHudRuntime((snapshot) => shown.push(snapshot));
    frame?.(1);
    expect(shown.map((snapshot) => snapshot.stream)).toEqual([[{ metric: 'ui.header.render', value: 1 }]]);

    const scheduled = frame as FrameRequestCallback | null;
    runtime.stop();
    scheduled?.(1_000);
    expect(shown).toHaveLength(1);
  });
});
