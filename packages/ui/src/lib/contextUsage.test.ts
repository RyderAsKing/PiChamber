import { describe, expect, test } from 'bun:test';
import type { SessionMessageRecord } from '@/lib/chat/types';
import { formatTokens, latestUsage, measureContext } from './contextUsage';

const usage = (input: number, output: number, cacheRead: number, cacheWrite: number) => (
  { input, output, cacheRead, cacheWrite, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
);
const model = { providerID: 'p', modelID: 'm' };
const answer = (id: string, counted?: ReturnType<typeof usage>): SessionMessageRecord => (
  { info: { id, role: 'assistant', model, ...(counted ? { usage: counted } : {}) }, parts: [] }
);

describe('context usage', () => {
  test('comes from the newest answer Pi counted, not an interrupted one after it', () => {
    const counted = usage(10, 5, 0, 0);
    const user: SessionMessageRecord = { info: { id: 'u', role: 'user' }, parts: [] };
    expect(latestUsage([answer('a', usage(1, 1, 0, 0)), answer('b', counted), user, answer('c'), answer('d', usage(0, 0, 0, 0))]))
      .toEqual({ usage: counted, model });
    expect(latestUsage([user, answer('c')])).toBeNull();
  });

  test.each([
    // The model's own output is not in the window it was sent.
    ['part full', usage(100, 999, 250, 150), 1000, { tokens: 500, percentage: 50, cacheHitPercent: 50 }],
    ['over the limit, capped', usage(100_000, 0, 0, 0), 10, { tokens: 100_000, percentage: 999, cacheHitPercent: 0 }],
    ['an unknown limit', usage(100, 0, 0, 0), 0, { tokens: 100, percentage: null, cacheHitPercent: 0 }],
  ])('measures %s', (_name, counted, limit, expected) => {
    expect(measureContext({ usage: counted, model }, limit, 0)).toMatchObject(expected);
  });

  test.each([[999, '999'], [1_500, '1.5K'], [2_000_000, '2.0M']])('writes %d as %s', (tokens, text) => {
    expect(formatTokens(tokens)).toBe(text);
  });
});
