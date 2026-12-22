import { describe, expect, test } from 'bun:test';

import { createSnapshotSelectorCache } from './select-snapshot';

describe('createSnapshotSelectorCache', () => {
  test('keeps the previous selection when the store snapshot identity is unchanged, even if the selector allocates', () => {
    const snapshot = { n: 1 };
    const getSelection = createSnapshotSelectorCache<typeof snapshot, { n: number }>();
    let calls = 0;
    const selector = (value: typeof snapshot) => {
      calls += 1;
      return { n: value.n };
    };
    const first = getSelection(snapshot, selector);
    const second = getSelection(snapshot, selector);
    expect(second).toBe(first);
    expect(calls).toBe(1);
  });

  test('returns a new selection when the selected value changes', () => {
    const getSelection = createSnapshotSelectorCache<{ n: number }, number>();
    const first = getSelection({ n: 1 }, (snapshot) => snapshot.n);
    const second = getSelection({ n: 2 }, (snapshot) => snapshot.n);
    expect(first).toBe(1);
    expect(second).toBe(2);
  });

  test('does not re-run a changed selector against an unchanged snapshot identity', () => {
    const snapshot = { a: 1, b: 2 };
    const getSelection = createSnapshotSelectorCache<typeof snapshot, number>();
    expect(getSelection(snapshot, (value) => value.a)).toBe(1);
    expect(getSelection(snapshot, (value) => value.b)).toBe(1);
  });

  test('entity lookups stay correct when they happen outside the snapshot cache', () => {
    const snapshot = {
      bySession: new Map([
        ['check', { text: 'check CSEO structure' }],
        ['look', { text: 'Take a look at CSEO' }],
      ]),
    };
    const getSelection = createSnapshotSelectorCache<typeof snapshot, Map<string, { text: string }>>();
    const bySession = getSelection(snapshot, (value) => value.bySession);
    expect(bySession.get('check')?.text).toBe('check CSEO structure');
    expect(getSelection(snapshot, (value) => value.bySession).get('look')?.text).toBe('Take a look at CSEO');
  });

  test('falls back to Object.is when a non-function equality argument is passed', () => {
    const getSelection = createSnapshotSelectorCache<{ n: number }, number>();
    expect(getSelection({ n: 1 }, (snapshot) => snapshot.n, '/repo' as never)).toBe(1);
    expect(getSelection({ n: 1 }, (snapshot) => snapshot.n, undefined)).toBe(1);
  });
});
