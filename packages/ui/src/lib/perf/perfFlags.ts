import { getSafeStorage } from '@/stores/utils/safeStorage';

const PERF_HUD_STORAGE_KEY = 'pichamber_perf_hud';

type PerfHudListener = () => void;

const listeners = new Set<PerfHudListener>();

let hudEnabled = getSafeStorage().getItem(PERF_HUD_STORAGE_KEY) === '1';
let queryParamApplied = false;

const notify = (): void => {
  for (const listener of listeners) listener();
};

export const isPerfHudEnabled = (): boolean => hudEnabled;

export const subscribePerfHudEnabled = (listener: PerfHudListener): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const setPerfHudEnabled = (enabled: boolean): void => {
  const changed = hudEnabled !== enabled;
  hudEnabled = enabled;
  if (enabled) getSafeStorage().setItem(PERF_HUD_STORAGE_KEY, '1');
  else getSafeStorage().removeItem(PERF_HUD_STORAGE_KEY);
  if (changed) notify();
};

/** `?perf=1` and `?perf=0` switch the overlay, once per page load, so turning it off by hand sticks. */
export const applyPerfHudQueryParamOnce = (): void => {
  if (queryParamApplied) return;
  queryParamApplied = true;
  const value = new URLSearchParams(window.location.search).get('perf');
  if (value === '1' || value === '0') setPerfHudEnabled(value === '1');
};
