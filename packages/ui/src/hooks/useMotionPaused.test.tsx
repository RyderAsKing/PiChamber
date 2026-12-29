import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { act, mount, mountHook, settle } from '@/test-kit/page';

import { MotionPauseEffect, useMotionPaused } from '@/hooks/useMotionPaused';
import { MOTION_PAUSED_ATTRIBUTE, isMotionPaused, setMotionPaused } from '@/lib/motionPause';
import { useUIStore } from '@/stores/useUIStore';

/** The page is focused until the window says otherwise, as in a browser. */
let focused = true;
document.hasFocus = () => focused;

/** `window` is the test page's global, so these reach what the effect listens on. */
const blur = () => act(async () => { focused = false; window.dispatchEvent(new Event('blur')); });
const focus = () => act(async () => { focused = true; window.dispatchEvent(new Event('focus')); });
const show = (visibility: 'hidden' | 'visible') => act(async () => {
  Object.assign(document, { visibilityState: visibility, hidden: visibility === 'hidden' });
  document.dispatchEvent(new Event('visibilitychange'));
});
const turnOn = (on: boolean) => settle(() => useUIStore.setState({ pauseAnimationsWhenUnfocused: on }));
const attribute = () => document.documentElement.getAttribute(MOTION_PAUSED_ATTRIBUTE);

beforeEach(() => {
  focused = true;
  Object.assign(document, { visibilityState: 'visible', hidden: false });
  useUIStore.setState({ pauseAnimationsWhenUnfocused: false });
  setMotionPaused(false);
});
afterEach(() => {
  // No test hands the next one a page that is already paused.
  setMotionPaused(false);
});

describe('pausing animations while the page is unfocused', () => {
  test('is off by default, so blurring leaves the page alone', async () => {
    expect(useUIStore.getInitialState().pauseAnimationsWhenUnfocused).toBe(false);
    await mount(<MotionPauseEffect />);
    await blur();
    expect([attribute(), isMotionPaused()]).toEqual([null, false]);
  });

  test('turned on, pauses on blur and resumes on focus', async () => {
    useUIStore.setState({ pauseAnimationsWhenUnfocused: true });
    await mount(<MotionPauseEffect />);
    // Nothing is paused until the window leaves.
    expect([attribute(), isMotionPaused()]).toEqual([null, false]);
    await blur();
    expect([attribute(), isMotionPaused()]).toEqual(['', true]);
    await focus();
    expect([attribute(), isMotionPaused()]).toEqual([null, false]);
  });

  test('a hidden page pauses too, and stays paused when it is shown again while unfocused', async () => {
    useUIStore.setState({ pauseAnimationsWhenUnfocused: true });
    await mount(<MotionPauseEffect />);
    await show('hidden');
    expect([attribute(), isMotionPaused()]).toEqual(['', true]);
    await show('visible');
    expect([attribute(), isMotionPaused()]).toEqual([null, false]);
    await blur();
    await show('hidden');
    await show('visible');
    expect([attribute(), isMotionPaused()]).toEqual(['', true]);
    await focus();
    expect([attribute(), isMotionPaused()]).toEqual([null, false]);
  });

  test('turning the setting off while unfocused resumes the animations', async () => {
    useUIStore.setState({ pauseAnimationsWhenUnfocused: true });
    await mount(<MotionPauseEffect />);
    await blur();
    expect(isMotionPaused()).toBe(true);
    await turnOn(false);
    expect([attribute(), isMotionPaused()]).toEqual([null, false]);
  });

  test('unmounting the effect resumes the animations', async () => {
    useUIStore.setState({ pauseAnimationsWhenUnfocused: true });
    const view = await mount(<MotionPauseEffect />);
    await blur();
    expect(isMotionPaused()).toBe(true);
    await view.unmount();
    expect([attribute(), isMotionPaused()]).toEqual([null, false]);
  });

  test('the hook reads the attribute, whoever sets it', async () => {
    const probe = await mountHook(() => useMotionPaused(), undefined);
    expect(probe.current).toBe(false);
    await act(async () => setMotionPaused(true));
    expect(probe.current).toBe(true);
    await act(async () => setMotionPaused(false));
    expect(probe.current).toBe(false);
  });
});
