import React from 'react';

import { isMotionPaused, setMotionPaused, subscribeMotionPaused } from '@/lib/motionPause';
import { useUIStore } from '@/stores/useUIStore';

/** Whether motion is being held still right now (see `MotionPauseEffect`). */
export const useMotionPaused = (): boolean =>
  React.useSyncExternalStore(subscribeMotionPaused, isMotionPaused, () => false);

const pageHidden = () => document.visibilityState === 'hidden' || document.hidden === true;

/**
 * Keeps the root `data-motion-paused` attribute in step with the
 * `pauseAnimationsWhenUnfocused` setting: on while the window is unfocused or
 * the page is hidden, otherwise off. Stays inert while the setting is off.
 */
export const MotionPauseEffect: React.FC = () => {
  const enabled = useUIStore((state) => state.pauseAnimationsWhenUnfocused);

  React.useEffect(() => {
    if (!enabled) {
      setMotionPaused(false);
      return;
    }
    let focused = document.hasFocus?.() ?? true;
    const update = () => setMotionPaused(!focused || pageHidden());
    const onFocus = () => {
      focused = true;
      update();
    };
    const onBlur = () => {
      focused = false;
      update();
    };
    const onVisibilityChange = () => {
      if (!pageHidden()) focused = document.hasFocus?.() ?? true;
      update();
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    update();
    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      setMotionPaused(false);
    };
  }, [enabled]);

  return null;
};
