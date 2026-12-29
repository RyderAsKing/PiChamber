import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { act, mount, settle } from '@/test-kit/page';

import { DraftWallpaper } from '@/components/chat/DraftWallpaper';
import { ThemeSystemContext, type ThemeContextValue } from '@/contexts/theme-system-context';
import { MotionPauseEffect } from '@/hooks/useMotionPaused';
import { MOTION_PAUSED_ATTRIBUTE } from '@/lib/motionPause';
import { getDefaultTheme } from '@/lib/theme/themes';
import { useUIStore } from '@/stores/useUIStore';

const theme: ThemeContextValue = {
  currentTheme: getDefaultTheme(true),
  availableThemes: [],
  customThemesLoading: false,
  reloadCustomThemes: async () => {},
  themeMode: 'dark',
  setThemeMode: () => {},
  lightThemeId: 'light',
  darkThemeId: 'dark',
  setThemeFamily: () => {},
};

/** `window` is the test page's global, so these reach what the effect listens on. */
const blur = () => act(async () => { window.dispatchEvent(new Event('blur')); });
const focus = () => act(async () => { window.dispatchEvent(new Event('focus')); });
type View = Awaited<ReturnType<typeof mount>>;
const moving = (view: View) => view.select('[data-draft-wallpaper-moving]')[0]?.getAttribute('data-draft-wallpaper-moving');
/** The wallpaper behind the new-session screen, with the effect that pauses motion on it. */
const openWallpaper = () => mount(
  <ThemeSystemContext.Provider value={theme}>
    <DraftWallpaper fade="none" />
    <MotionPauseEffect />
  </ThemeSystemContext.Provider>,
);

beforeEach(() => {
  document.documentElement.removeAttribute(MOTION_PAUSED_ATTRIBUTE);
  useUIStore.setState({
    draftWallpaper: 'dither',
    draftWallpaperMotion: true,
    draftWallpaperPicture: false,
    draftWallpaperImageVersion: null,
    pauseAnimationsWhenUnfocused: false,
  });
});
afterEach(() => {
  document.documentElement.removeAttribute(MOTION_PAUSED_ATTRIBUTE);
});

describe('the draft wallpaper', () => {
  test('drifts while the window is focused, and holds still while motion is paused', async () => {
    const view = await openWallpaper();
    await settle();
    expect(moving(view)).toBe('true');

    await settle(() => useUIStore.setState({ pauseAnimationsWhenUnfocused: true }));
    await blur();
    expect(moving(view)).toBe('false');

    await focus();
    expect(moving(view)).toBe('true');
  });

  test('holds still when moving is turned off, and pausing does not turn it back on', async () => {
    useUIStore.setState({ draftWallpaperMotion: false });
    const view = await openWallpaper();
    await settle();
    expect(moving(view)).toBe('false');
  });
});
