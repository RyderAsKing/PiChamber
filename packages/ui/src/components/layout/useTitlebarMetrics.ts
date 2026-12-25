import React from 'react';
import { invokeDesktop, isDesktopShell, usesFramelessElectronChrome } from '@/lib/desktop';
import { useTabletStandalonePwaRuntime } from '@/lib/device';

export const isMacDesktopApp = (): boolean => isDesktopShell() && /Macintosh|Mac OS X/.test(navigator.userAgent);

const useMacFullscreen = (): boolean => {
  const [isFullscreen, setIsFullscreen] = React.useState(false);
  React.useEffect(() => {
    if (!isMacDesktopApp()) return;
    let disposed = false;
    const read = () => {
      void invokeDesktop<boolean>('desktop_is_window_fullscreen').catch(() => false).then((value) => {
        if (!disposed) setIsFullscreen(value === true);
      });
    };
    read();
    window.addEventListener('pichamber:window-resized', read);
    return () => {
      disposed = true;
      window.removeEventListener('pichamber:window-resized', read);
    };
  }, []);
  return isFullscreen;
};

/**
 * Publishes what the rest of the window lines up with: the header's height, and
 * the room the OS window controls (macOS traffic lights, a window controls
 * overlay) need on the left, which the sidebar's top strip takes while open.
 */
export const useTitlebarMetrics = (headerRef: React.RefObject<HTMLElement | null>): void => {
  const isMacFullscreen = useMacFullscreen();
  const isTabletPwa = useTabletStandalonePwaRuntime();
  const wcoInset = 'calc(0.75rem + var(--oc-wco-left-inset, 0px))';
  const leftInset = isMacDesktopApp()
    ? (isMacFullscreen ? '0.75rem' : '5.5rem')
    : isTabletPwa
      ? `max(${wcoInset}, 5.5rem)`
      : isDesktopShell() && !usesFramelessElectronChrome() ? '0.75rem' : wcoInset;

  React.useEffect(() => {
    document.documentElement.style.setProperty('--oc-titlebar-left-inset', leftInset);
  }, [leftInset]);

  React.useEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const publish = () => {
      const height = header.getBoundingClientRect().height;
      const { style } = document.documentElement;
      // Writing a root property restyles the whole document, so only when it changed.
      if (height && style.getPropertyValue('--oc-header-height') !== `${height}px`) {
        style.setProperty('--oc-header-height', `${height}px`);
      }
    };
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(header);
    return () => observer.disconnect();
  }, [headerRef]);
};
