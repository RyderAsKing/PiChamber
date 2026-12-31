import React from 'react';
import { shallow } from 'zustand/shallow';
import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { isDesktopShell } from '@/lib/desktop';
import { isIPadApp } from '@/lib/platform';
import { isMobileSurfaceRuntime } from '@/lib/runtimeSurface';

type DeviceType = 'desktop' | 'mobile' | 'tablet';

export interface DeviceInfo {
  isMobile: boolean;
  isTablet: boolean;
  deviceType: DeviceType;
  screenWidth: number;
  hasTouchInput: boolean;
  hasTouchOnlyPointer: boolean;
}

const MOBILE_MAX_WIDTH_PX = 768;
const TABLET_MAX_WIDTH_PX = 1024;

const matchesMedia = (query: string): boolean => window.matchMedia?.(query).matches ?? false;

export const prefersReducedMotion = (): boolean => matchesMedia('(prefers-reduced-motion: reduce)');

const hasDesktopSurfaceOverride = (): boolean => (
  Boolean(getRegisteredRuntimeAPIs()?.editor)
  || new URLSearchParams(window.location.search).get('surface') === 'desktop'
);

const isExplicitTablet = (): boolean => {
  const { userAgent, platform, maxTouchPoints } = navigator;
  const isIPad = /iPad/i.test(userAgent)
    || ((/Macintosh|MacIntel/i.test(userAgent) || /MacIntel/i.test(platform)) && maxTouchPoints > 1);
  const isAndroidTablet = /Android/i.test(userAgent) && !/Mobile/i.test(userAgent);
  return isIPad || isAndroidTablet || /Tablet/i.test(userAgent);
};

/** Reads the device and marks the root element with it, which the stylesheets key on. */
export function getDeviceInfo(): DeviceInfo {
  const width = window.innerWidth;
  // Desktop panels are desktop surfaces even when their viewport is narrow.
  const isDesktopRuntime = isDesktopShell() || hasDesktopSurfaceOverride();
  const hasTouchOnlyPointer = matchesMedia('(pointer: coarse)') || matchesMedia('(hover: none)');
  const hasTouchInput = hasTouchOnlyPointer || navigator.maxTouchPoints > 0;

  let deviceType: DeviceType = 'desktop';
  if (isDesktopRuntime) {
    deviceType = 'desktop';
  } else if (isMobileSurfaceRuntime()) {
    // The mobile surface (Capacitor shell or hosted MobileApp) IS the phone
    // UI: every component in that tree is built mobile-first, so wide devices
    // (iPad, Android tablets, rotated phones) must not fall into
    // tablet/desktop branches scattered across shared components.
    // Tablet layout upgrades gate on useTabletLayout() (a size class) instead.
    deviceType = 'mobile';
  } else if (hasTouchInput && (width <= TABLET_MAX_WIDTH_PX || isExplicitTablet())) {
    deviceType = 'tablet';
  }

  const { classList } = document.documentElement;
  classList.remove('device-mobile', 'device-tablet', 'device-desktop');
  classList.add(`device-${deviceType}`);
  classList.toggle('desktop-runtime', isDesktopRuntime);
  classList.toggle('mobile-pointer', !isDesktopRuntime && hasTouchInput);

  return {
    isMobile: deviceType === 'mobile',
    isTablet: deviceType === 'tablet',
    deviceType,
    screenWidth: width,
    hasTouchInput,
    hasTouchOnlyPointer,
  };
}

/**
 * A hook over something read from the window. All its users share one set of
 * listeners, and a burst of events is read once, on the next frame.
 */
const createWindowHook = <T>(
  read: () => T,
  serverValue: T,
  { events, queries }: { events: string[]; queries: string[] },
): (() => T) => {
  const subscribers = new Set<() => void>();
  let snapshot: T | undefined;
  let frame: number | undefined;
  let mediaQueries: MediaQueryList[] = [];

  const getSnapshot = (): T => (snapshot ??= read());

  const update = () => {
    frame = undefined;
    const next = read();
    if (shallow(snapshot, next)) return;
    snapshot = next;
    subscribers.forEach((notify) => notify());
  };
  const schedule = () => {
    frame ??= window.requestAnimationFrame(update);
  };

  const start = () => {
    snapshot = read();
    events.forEach((event) => window.addEventListener(event, schedule));
    mediaQueries = queries.flatMap((query) => window.matchMedia?.(query) ?? []);
    mediaQueries.forEach((query) => query.addEventListener('change', schedule));
  };
  const stop = () => {
    events.forEach((event) => window.removeEventListener(event, schedule));
    mediaQueries.forEach((query) => query.removeEventListener('change', schedule));
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    frame = undefined;
    snapshot = undefined;
  };

  const subscribe = (notify: () => void) => {
    subscribers.add(notify);
    if (subscribers.size === 1) start();
    return () => {
      subscribers.delete(notify);
      if (subscribers.size === 0) stop();
    };
  };

  return () => React.useSyncExternalStore(subscribe, getSnapshot, () => serverValue);
};

export const useDeviceInfo = createWindowHook<DeviceInfo>(getDeviceInfo, {
  isMobile: false,
  isTablet: false,
  deviceType: 'desktop',
  screenWidth: 1024,
  hasTouchInput: false,
  hasTouchOnlyPointer: false,
}, { events: ['resize'], queries: ['(pointer: coarse)', '(hover: none)'] });

/** Whether the window has no room for a panel beside the chat, so panels lie over it. */
export const useNarrowWindow = createWindowHook<boolean>(
  () => window.innerWidth < MOBILE_MAX_WIDTH_PX,
  false,
  { events: ['resize'], queries: [] },
);

const isStandalone = (): boolean => (
  (navigator as Navigator & { standalone?: boolean }).standalone === true
  || matchesMedia('(display-mode: standalone)')
  || matchesMedia('(display-mode: fullscreen)')
);

export const useTabletStandalonePwaRuntime = createWindowHook<boolean>(
  () => !isDesktopShell()
    && isStandalone()
    && navigator.maxTouchPoints > 0
    && window.innerWidth > MOBILE_MAX_WIDTH_PX,
  false,
  { events: ['resize', 'focus'], queries: ['(display-mode: standalone)', '(display-mode: fullscreen)'] },
);

const INSTALLED_DISPLAY_MODES = [
  '(display-mode: standalone)',
  '(display-mode: minimal-ui)',
  '(display-mode: fullscreen)',
  '(display-mode: window-controls-overlay)',
];

/** Whether the page runs in a browser tab rather than as an installed app. */
export const isBrowserTab = (): boolean => (
  !document.referrer.startsWith('android-app://')
  && !isStandalone()
  && !INSTALLED_DISPLAY_MODES.some(matchesMedia)
);

export const useIsBrowserTab = createWindowHook<boolean>(
  isBrowserTab,
  true,
  { events: ['appinstalled', 'focus'], queries: INSTALLED_DISPLAY_MODES },
);

type Orientation = 'portrait' | 'landscape';

export const useOrientation = createWindowHook<Orientation>(
  () => (matchesMedia('(orientation: landscape)') ? 'landscape' : 'portrait'),
  'portrait',
  { events: [], queries: ['(orientation: landscape)'] },
);

/**
 * Smallest viewport side that earns the tablet layout, following Android's
 * long-standing `sw600dp` size class. The SHORT side is what makes this a size
 * question rather than a device question: a phone reports ~360-430 whichever
 * way it is held, a 7"+ tablet or an unfolded book foldable reports ~600+, and
 * a foldable folded shut drops back under it. So a fold is just a resize, and
 * nothing here has to know what a foldable is.
 */
const TABLET_LAYOUT_MIN_SHORT_SIDE_PX = 600;
/**
 * Width below which the workspace cannot become a side panel: the sessions
 * sidebar (~320) plus the panel (~380) plus a chat column that is still worth
 * reading. Unfolded book foldables land under this even "landscape", so they
 * keep the full-cover drawer in both orientations — which is the whole point,
 * their wide side is barely wider than a tablet's narrow one.
 */
const WORKSPACE_PANEL_MIN_WIDTH_PX = 1000;

export interface TabletLayout {
  /** Sessions become a persistent sidebar, dropdowns become anchored popovers. */
  enabled: boolean;
  /** There is room for the workspace beside the chat instead of over it. */
  roomyForPanels: boolean;
}

export const readTabletLayout = (): TabletLayout => {
  const width = window.innerWidth;
  const height = window.innerHeight;
  // iPads answer this on identity too: iPadOS reports odd viewports in Slide
  // Over / Split View, and a device we KNOW is a tablet should not flip to the
  // phone layout because it was given a narrow slice.
  const enabled = isIPadApp() || Math.min(width, height) >= TABLET_LAYOUT_MIN_SHORT_SIDE_PX;
  return {
    enabled,
    roomyForPanels: enabled && width > height && width >= WORKSPACE_PANEL_MIN_WIDTH_PX,
  };
};

/**
 * The tablet layout decision, live.
 *
 * Deliberately a hook over a one-shot check: foldables change size class while
 * the app runs, and the Android shell keeps the WebView alive across the fold
 * (`configChanges` covers screenSize), so every consumer has to re-decide
 * rather than remember what it saw at mount.
 */
export const useTabletLayout = createWindowHook<TabletLayout>(
  readTabletLayout,
  { enabled: false, roomyForPanels: false },
  { events: ['resize'], queries: ['(orientation: landscape)'] },
);
