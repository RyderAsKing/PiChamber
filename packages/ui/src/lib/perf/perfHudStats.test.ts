import { describe, expect, test } from 'bun:test';

import {
  createFrameStats,
  heapBytesToMb,
  percentile,
  selectTopCounters,
} from './perfHudStats';

describe('perfHudStats', () => {
  test('percentile uses the ceiling rank', () => {
    expect(percentile([], 95)).toBe(0);
    expect(percentile([10], 95)).toBe(10);
    expect(percentile([1, 2, 3, 4, 20], 95)).toBe(20);
    expect(percentile([8, 8, 8, 8, 50], 95)).toBe(50);
  });

  test('frame stats report fps and p95 over the sample window', () => {
    const frames = createFrameStats();
    frames.sample(0);
    frames.sample(16);
    frames.sample(32);
    frames.sample(48);
    const snapshot = frames.snapshot();
    expect(snapshot.lastMs).toBe(16);
    expect(snapshot.p95Ms).toBe(16);
    expect(snapshot.fps).toBeGreaterThan(60);
    expect(snapshot.fps).toBeLessThan(70);
  });

  test('selectTopCounters drops zeros and keeps the largest values', () => {
    expect(selectTopCounters([
      { metric: 'ui.message_list.render', value: 12 },
      { metric: 'ui.header.render', value: 0 },
      { metric: 'ui.markdown_renderer.render', value: 40 },
      { metric: 'ui.chat_message.render', value: 9 },
    ], 2)).toEqual([
      { metric: 'ui.markdown_renderer.render', value: 40 },
      { metric: 'ui.message_list.render', value: 12 },
    ]);
  });

  test('heapBytesToMb rejects invalid values', () => {
    expect(heapBytesToMb(undefined)).toBe(null);
    expect(heapBytesToMb(-1)).toBe(null);
    expect(heapBytesToMb(8 * 1024 * 1024)).toBe(8);
  });
});
