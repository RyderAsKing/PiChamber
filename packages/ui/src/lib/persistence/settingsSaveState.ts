export type SettingsSaveState = 'idle' | 'saving' | 'error';

const ERROR_SHOWN_MS = 6_000;

let saveState: SettingsSaveState = 'idle';
let resetTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

export const getSettingsSaveState = (): SettingsSaveState => saveState;

export const subscribeToSettingsSaveState = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/**
 * Drives the shared save indicator, also for pages that save through their own
 * APIs instead of updateDesktopSettings. 'error' goes back to idle by itself.
 */
export const reportSettingsSaveState = (state: 'saving' | 'saved' | 'error'): void => {
  clearTimeout(resetTimer);
  const next = state === 'saved' ? 'idle' : state;
  if (next !== saveState) {
    saveState = next;
    listeners.forEach((listener) => listener());
  }
  if (next === 'error') resetTimer = setTimeout(() => reportSettingsSaveState('saved'), ERROR_SHOWN_MS);
};
