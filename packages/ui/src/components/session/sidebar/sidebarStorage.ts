import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';

/** Per-device view state. Storage that is missing or broken reads as nothing saved. */
export const readStored = (key: string): unknown => {
  try {
    return JSON.parse(getDeferredSafeStorage().getItem(key) ?? 'null');
  } catch {
    return null;
  }
};

export const readStoredSet = (key: string): Set<string> => {
  const stored = readStored(key);
  return new Set(Array.isArray(stored) ? stored.filter((item) => typeof item === 'string') : []);
};

export const writeStored = (key: string, value: unknown): void => {
  try {
    getDeferredSafeStorage().setItem(key, JSON.stringify(value));
  } catch { /* storage unavailable */ }
};
