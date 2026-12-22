import { afterEach, describe, expect, test } from 'bun:test';
import { getSafeStorage } from '@/stores/utils/safeStorage';

const originalWindow = (globalThis as { window?: unknown }).window;

/** The module as a page load with this query string gets it. */
const loadPage = async (search: string) => {
  (globalThis as { window: unknown }).window = { location: { search } };
  return await import(`./perfFlags.ts?page=${search}-${Math.random()}`) as typeof import('./perfFlags');
};

describe('perfFlags', () => {
  afterEach(() => {
    getSafeStorage().removeItem('pichamber_perf_hud');
    (globalThis as { window: unknown }).window = originalWindow;
  });

  test('keeps the HUD flag for the next page load', async () => {
    (await loadPage('')).setPerfHudEnabled(true);
    const flags = await loadPage('');
    expect(flags.isPerfHudEnabled()).toBe(true);
    flags.setPerfHudEnabled(false);
    expect((await loadPage('')).isPerfHudEnabled()).toBe(false);
  });

  test('applies ?perf=1 and ?perf=0, once per page load', async () => {
    const on = await loadPage('?perf=1');
    on.applyPerfHudQueryParamOnce();
    expect(on.isPerfHudEnabled()).toBe(true);
    on.setPerfHudEnabled(false);
    on.applyPerfHudQueryParamOnce();
    expect(on.isPerfHudEnabled()).toBe(false);

    on.setPerfHudEnabled(true);
    const unrelated = await loadPage('?tab=chat');
    unrelated.applyPerfHudQueryParamOnce();
    expect(unrelated.isPerfHudEnabled()).toBe(true);
    const off = await loadPage('?tab=chat&perf=0');
    off.applyPerfHudQueryParamOnce();
    expect(off.isPerfHudEnabled()).toBe(false);
  });
});
