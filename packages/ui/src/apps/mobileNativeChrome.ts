import React from 'react';

import { resetHardwareKeyboardDetection, startHardwareKeyboardBridge } from '@/lib/hardwareKeyboard';
import { recordMobileDiagnostic } from '@/lib/mobile-error-log';
import { getClientPlatform, isCapacitorApp as isCapacitorMobileApp } from '@/lib/platform';
import { startNativeKeyboard } from './nativeKeyboard';
import { createUndoList, type UndoList } from './undoList';

export { isCapacitorMobileApp };

const showStatusBar = async (): Promise<void> => {
  const { StatusBar, Style } = await import('@capacitor/status-bar');
  if (getClientPlatform() !== 'android') {
    await StatusBar.setStyle({ style: Style.Default }).catch(() => undefined);
    await StatusBar.setOverlaysWebView({ overlay: true }).catch(() => undefined);
    await StatusBar.show().catch(() => undefined);
    return;
  }
  // The page starts below the bar, which is painted with the theme's background
  // (its saved splash colour). From Android 15 on the page always goes under it
  // and both calls do nothing; mobile.css then pads the page.
  const isDark = document.documentElement.classList.contains('dark');
  const color = localStorage.getItem(isDark ? 'splashBgDark' : 'splashBgLight') || (isDark ? '#171515' : '#fffdf4');
  await StatusBar.setOverlaysWebView({ overlay: false }).catch(() => undefined);
  await StatusBar.setBackgroundColor({ color }).catch(() => undefined);
  // Named for the background: Style.Dark has light text.
  await StatusBar.setStyle({ style: isDark ? Style.Dark : Style.Light }).catch(() => undefined);
  await StatusBar.show().catch(() => undefined);
};

/** iOS can forget the status bar's look during startup and in the background, so it is set again after both. */
const keepStatusBar = async (undo: UndoList): Promise<void> => {
  await showStatusBar();
  const retry = window.setTimeout(() => void showStatusBar(), 400);
  undo.add(() => window.clearTimeout(retry));
  const { App } = await import('@capacitor/app');
  undo.add(await App.addListener('appStateChange', ({ isActive }) => {
    if (isActive) void showStatusBar();
  }));
};

/** Fits the page into the native app: its status bar, its keyboards and its back button. */
export const useNativeMobileChrome = (): void => {
  React.useEffect(() => {
    if (!isCapacitorMobileApp()) return;
    const undo = createUndoList();
    const { classList } = document.documentElement;
    classList.add('oc-capacitor-app');
    if (getClientPlatform() === 'android') classList.add('oc-platform-android');
    undo.add(() => classList.remove('oc-capacitor-app', 'oc-platform-android'));

    void installNativeAndroidBackButtonListener();
    undo.add(startHardwareKeyboardBridge());
    undo.add(resetHardwareKeyboardDetection);
    void keepStatusBar(undo).catch(() => undefined);
    void startNativeKeyboard(undo).catch(() => undefined);
    return undo.run;
  }, []);
};

/** Calls back once each time the app comes back from the background. */
export const useNativeMobileLifecycle = (onResume: () => void): void => {
  const wasInactiveRef = React.useRef(false);

  React.useEffect(() => {
    if (!isCapacitorMobileApp()) return;
    const undo = createUndoList();

    // iOS can miss the app's own events after a long time away, so the page's
    // visibility counts too; whichever comes first is the one that is used.
    const report = (code: string, isActive: boolean) => {
      recordMobileDiagnostic('app-lifecycle', { code });
      const isBack = isActive && wasInactiveRef.current;
      wasInactiveRef.current = !isActive;
      if (isBack) onResume();
    };
    const onVisibility = () => {
      const isHidden = document.visibilityState === 'hidden';
      report(isHidden ? 'hidden' : 'visible', !isHidden);
    };
    document.addEventListener('visibilitychange', onVisibility);
    undo.add(() => document.removeEventListener('visibilitychange', onVisibility));

    void import('@capacitor/app').then(async ({ App }) => {
      undo.add(await App.addListener('appStateChange', ({ isActive }) => report(isActive ? 'resume' : 'pause', isActive)));
      undo.add(await App.addListener('resume', () => report('resume', true)));
    }).catch(() => undefined);
    return undo.run;
  }, [onResume]);
};

type NativeBackHandler = () => boolean;

const nativeBackHandlerStack: NativeBackHandler[] = [];
let backButtonListener: Promise<{ remove: () => Promise<void> | void } | null> | null = null;

const dispatchNativeAndroidBackButton = (): boolean => {
  for (let i = nativeBackHandlerStack.length - 1; i >= 0; i--) {
    try {
      if (nativeBackHandlerStack[i]()) {
        return true;
      }
    } catch {
      // Ignore error and fall through to previous handler
    }
  }
  return false;
};

const installNativeAndroidBackButtonListener = (): Promise<void> => {
  if (!isCapacitorMobileApp()) return Promise.resolve();
  if (!backButtonListener) {
    backButtonListener = import('@capacitor/app')
      .then(({ App }) =>
        App.addListener('backButton', () => {
          if (!dispatchNativeAndroidBackButton()) {
            void App.minimizeApp().catch(() => undefined);
          }
        }),
      )
      .catch(() => null);
  }
  return backButtonListener.then(() => undefined);
};

export const uninstallNativeAndroidBackButtonListenerForTests = async (): Promise<void> => {
  const handle = await backButtonListener?.catch(() => null);
  await handle?.remove();
  backButtonListener = null;
  nativeBackHandlerStack.length = 0;
};

export const useNativeAndroidBackButton = (onBack: () => boolean): void => {
  const onBackRef = React.useRef(onBack);
  onBackRef.current = onBack;

  React.useEffect(() => {
    if (!isCapacitorMobileApp()) return;
    void installNativeAndroidBackButtonListener();

    const handler = () => onBackRef.current();
    nativeBackHandlerStack.push(handler);

    return () => {
      const index = nativeBackHandlerStack.lastIndexOf(handler);
      if (index !== -1) {
        nativeBackHandlerStack.splice(index, 1);
      }
    };
  }, []);
};

