import { flushPendingSettings, refreshDesktopSettings, updateDesktopSettings } from '@/lib/persistence';
import { areSettingsValuesEqual } from '@/lib/persistence/settingsEquality';
import { STORE_FIELD_NAMES } from '@/lib/persistence/settingsFields';
import { useUIStore } from '@/stores/useUIStore';

let running = false;

/**
 * Keeps this client and the server's settings together after the first read:
 *
 * - A setting changed in the UI store is saved; nothing else has to ask for
 *   it. Only the changed fields are sent: the server replaces each field it
 *   receives, so sending the rest too would let a window with an older copy
 *   overwrite what another client saved.
 *   `updateDesktopSettings` owns the debounce and the order of saves.
 * - Settings are read again when a change made elsewhere may have been missed:
 *   the page became visible or focused, or the network came back.
 *   `refreshDesktopSettings` owns the throttle, so every signal can call it.
 *
 * Start it only after the first read, or this client's old values would be
 * saved over the server's. Stopping sends what is still waiting.
 */
export const startSettingsSync = (): (() => void) => {
  if (typeof window === 'undefined' || running) return () => undefined;
  running = true;

  const unsubscribe = useUIStore.subscribe((state, previous) => {
    const changed = STORE_FIELD_NAMES.filter((key) => !areSettingsValuesEqual(state[key], previous[key]));
    if (changed.length > 0) {
      void updateDesktopSettings(Object.fromEntries(changed.map((key) => [key, state[key]])));
    }
  });

  const refresh = () => {
    if (document.visibilityState !== 'hidden') void refreshDesktopSettings();
  };
  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('focus', refresh);
  window.addEventListener('online', refresh);

  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    running = false;
    unsubscribe();
    document.removeEventListener('visibilitychange', refresh);
    window.removeEventListener('focus', refresh);
    window.removeEventListener('online', refresh);
    flushPendingSettings();
  };
};
