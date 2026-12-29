import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { holdWaitsFrom, pass, pendingWaits } from '@/test-kit/clock';
import { mount, mountHook, setGlobal, settle } from '@/test-kit/page';
import { useDurationTickerNow } from '@/hooks/useDurationTicker';
import { setMotionPaused } from '@/lib/motionPause';

import { WorkingMark } from '@/components/ui/WorkingMark';

// The grid steps by hand every 90 ms, so waits from 50 ms up happen when the test says.
holdWaitsFrom(50);

const PAUSED_ATTRIBUTE = 'data-motion-paused';
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';
const realMatchMedia = window.matchMedia;
type View = Awaited<ReturnType<typeof mount>>;

const cells = (view: View) => view.select('.pixel-loader-cell');
/** What each cell is drawn at: no screenshot, only the opacity the page carries. */
const opacities = (view: View) => cells(view).map((cell) => Number(cell.style.opacity));

beforeEach(() => {
  setMotionPaused(false);
});

afterEach(() => {
  setMotionPaused(false);
  setGlobal('matchMedia', realMatchMedia);
  document.documentElement.removeAttribute(PAUSED_ATTRIBUTE);
});

describe('the working mark', () => {
  test('draws nine cells, hidden from screen readers unless it is given a label', async () => {
    const view = await mount(<WorkingMark />);
    const mark = view.select('[data-working-mark]')[0];
    expect([cells(view).length, mark.getAttribute('aria-hidden'), mark.getAttribute('role'), mark.getAttribute('aria-label')])
      .toEqual([9, 'true', null, null]);
    await view.unmount();

    const labelled = await mount(<WorkingMark size="sm" className="size-4" label="Saving" />);
    const status = labelled.select('[data-working-mark]')[0];
    expect([cells(labelled).length, status.getAttribute('aria-hidden'), status.getAttribute('role'), status.getAttribute('aria-label')])
      .toEqual([9, null, 'status', 'Saving']);
    await labelled.unmount();
  });

  test('steps the cells by hand, with no CSS animation running', async () => {
    const view = await mount(<WorkingMark />);
    expect(cells(view).map((cell) => cell.style.animation ?? null)).toEqual(Array(9).fill(null));
    await view.unmount();
  });

  test('moves one step every 90 ms, between the dim and bright ends', async () => {
    const view = await mount(<WorkingMark />);
    const start = opacities(view);
    expect(start).toHaveLength(9);
    for (const value of start) expect(value).toBeGreaterThanOrEqual(0.15);

    await pass(45);
    expect(opacities(view)).toEqual(start);
    await pass(45);
    expect(opacities(view)).not.toEqual(start);

    // A whole 650 ms cycle, a step at a time: no cell leaves the dim-to-bright range.
    for (let step = 0; step < 7; step += 1) {
      await pass(90);
      for (const value of opacities(view)) {
        expect(value).toBeGreaterThanOrEqual(0.15);
        expect(value).toBeLessThanOrEqual(1);
      }
    }

    await view.unmount();
    // Nothing keeps ticking for marks that are gone.
    expect(pendingWaits()).toBe(0);
  });

  test('holds still while motion is paused, and steps again once it is not', async () => {
    // The module sets the attribute isMotionPaused() reads, and tells anything listening.
    const view = await mount(<WorkingMark />);
    const beforePause = opacities(view);
    await settle(() => setMotionPaused(true));

    // Sub-second steps no longer move the cells...
    await pass(90 * 4);
    expect(opacities(view)).toEqual(beforePause);
    // ...one step lands on the shared one-second tick...
    await pass(640);
    const pausedStep = opacities(view);
    expect(pausedStep).not.toEqual(beforePause);
    expect(pendingWaits()).toBe(1);
    // ...and the cells stay there for the rest of that second.
    await pass(90 * 4);
    expect(opacities(view)).toEqual(pausedStep);

    await settle(() => setMotionPaused(false));
    expect(pendingWaits()).toBe(1);
    await pass(90);
    expect(opacities(view)).not.toEqual(pausedStep);
    await view.unmount();
    expect(pendingWaits()).toBe(0);
  });

  test('while paused at mount, steps on the shared one-second ticker instead of its own 90 ms timer', async () => {
    await settle(() => setMotionPaused(true));
    const pausedAt = Date.now();
    const view = await mount(<WorkingMark />);
    const start = opacities(view);
    expect(start).toHaveLength(9);
    expect(pendingWaits()).toBe(1);

    const probe = await mountHook(() => useDurationTickerNow(true, 1000), undefined);
    expect(pendingWaits()).toBe(1);
    expect(probe.current).toBe(pausedAt);

    for (let step = 0; step < 4; step += 1) {
      await pass(90);
      expect(opacities(view)).toEqual(start);
    }
    await pass(639);
    expect(opacities(view)).toEqual(start);
    expect(probe.current).toBe(pausedAt);

    await pass(1);
    const afterFirstTick = opacities(view);
    expect(afterFirstTick).not.toEqual(start);
    expect(probe.current).toBe(pausedAt + 1000);
    expect(pendingWaits()).toBe(1);

    await pass(999);
    expect(opacities(view)).toEqual(afterFirstTick);
    await pass(1);
    expect(opacities(view)).not.toEqual(afterFirstTick);
    expect(probe.current).toBe(pausedAt + 2000);

    await view.unmount();
    expect(pendingWaits()).toBe(1);
    await probe.unmount();
    expect(pendingWaits()).toBe(0);
  });

  test('switches between its 90 ms timer and the shared one-second ticker as motion pauses and resumes', async () => {
    const view = await mount(<WorkingMark />);
    const start = opacities(view);
    expect(pendingWaits()).toBe(1);
    await pass(90);
    const live = opacities(view);
    expect(live).not.toEqual(start);

    await settle(() => setMotionPaused(true));
    expect(pendingWaits()).toBe(1);

    for (let step = 0; step < 4; step += 1) {
      await pass(90);
      expect(opacities(view)).toEqual(live);
    }
    await pass(639);
    expect(opacities(view)).toEqual(live);
    await pass(1);
    const pausedStep = opacities(view);
    expect(pausedStep).not.toEqual(live);
    expect(pendingWaits()).toBe(1);

    await pass(90);
    expect(opacities(view)).toEqual(pausedStep);

    await settle(() => setMotionPaused(false));
    expect(pendingWaits()).toBe(1);
    await pass(90);
    expect(opacities(view)).not.toEqual(pausedStep);
    expect(pendingWaits()).toBe(1);

    await view.unmount();
    expect(pendingWaits()).toBe(0);
  });

  test('holds still when the system asks for reduced motion', async () => {
    setGlobal('matchMedia', (media: string) => ({
      media,
      matches: media === REDUCED_MOTION,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }));
    const view = await mount(<WorkingMark />);
    const still = opacities(view);
    expect(still).toHaveLength(9);
    await pass(90 * 3);
    expect(opacities(view)).toEqual(still);
    await view.unmount();
  });
});
