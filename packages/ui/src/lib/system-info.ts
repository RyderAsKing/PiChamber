import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeKey, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';

export interface SystemInfo {
  pichamberVersion?: string;
  offlineMode?: boolean;
}

const SYSTEM_INFO_TTL_MS = 30_000;
const SYSTEM_INFO_FAILURE_COOLDOWN_MS = 5_000;

let cachedSystemInfo: { key: string; info: SystemInfo; expiresAt: number } | null = null;
let lastKnownOffline: { key: string; offlineMode: boolean } | null = null;
let lastFailure: { key: string; at: number } | null = null;
let inflightSystemInfo: { key: string; promise: Promise<SystemInfo> } | null = null;
let cacheGeneration = 0;

const offlineListeners = new Set<() => void>();

const notifyOfflineListeners = (): void => {
  for (const listener of offlineListeners) listener();
};

export const resetSystemInfoCache = (): void => {
  cacheGeneration += 1;
  cachedSystemInfo = null;
  lastKnownOffline = null;
  lastFailure = null;
  inflightSystemInfo = null;
  notifyOfflineListeners();
};

if (typeof window !== 'undefined') {
  subscribeRuntimeEndpointChanged(() => {
    resetSystemInfoCache();
  });
}

/**
 * Synchronous runtime-scoped offline state for consumers that must fail closed
 * until `/api/system/info` answers (`null` means not yet known for this runtime).
 */
export const getKnownOfflineMode = (): boolean | null => {
  const key = getRuntimeKey();
  if (cachedSystemInfo && cachedSystemInfo.key === key && Date.now() < cachedSystemInfo.expiresAt) {
    return cachedSystemInfo.info.offlineMode === true;
  }
  if (lastKnownOffline && lastKnownOffline.key === key) {
    return lastKnownOffline.offlineMode;
  }
  return null;
};

export const subscribeOfflineMode = (listener: () => void): (() => void) => {
  offlineListeners.add(listener);
  return () => {
    offlineListeners.delete(listener);
  };
};

/**
 * Shared `GET /api/system/info` reader for version and offline-mode state.
 * Callers share one runtime-scoped request; failures throw without populating
 * the cache so callers never mistake a failed read for online mode.
 */
export const fetchSystemInfo = async (options?: { fresh?: boolean }): Promise<SystemInfo> => {
  const key = getRuntimeKey();
  const generation = cacheGeneration;
  if (!options?.fresh) {
    const cached = cachedSystemInfo;
    if (cached && cached.key === key && Date.now() < cached.expiresAt) return cached.info;
    const inflight = inflightSystemInfo;
    if (inflight && inflight.key === key) return inflight.promise;
  }
  const promise = (async (): Promise<SystemInfo> => {
    try {
      const response = await runtimeFetch('/api/system/info', {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) {
        throw new Error(`System info responded with ${response.status}`);
      }
      const raw = (await response.json()) as { pichamberVersion?: unknown; offlineMode?: unknown } | null;
      const offlineMode = raw?.offlineMode === true;
      const info: SystemInfo = {
        ...(typeof raw?.pichamberVersion === 'string' && raw.pichamberVersion.trim().length > 0
          ? { pichamberVersion: raw.pichamberVersion.trim() }
          : {}),
        offlineMode,
      };
      if (cacheGeneration === generation && getRuntimeKey() === key) {
        if (!options?.fresh) {
          cachedSystemInfo = { key, info, expiresAt: Date.now() + SYSTEM_INFO_TTL_MS };
        }
        const changed = lastKnownOffline?.key !== key || lastKnownOffline.offlineMode !== offlineMode;
        lastKnownOffline = { key, offlineMode };
        lastFailure = null;
        if (changed) notifyOfflineListeners();
      }
      return info;
    } catch (error) {
      if (cacheGeneration === generation && getRuntimeKey() === key) {
        lastFailure = { key, at: Date.now() };
      }
      throw error;
    }
  })();
  if (!options?.fresh) inflightSystemInfo = { key, promise };
  try {
    return await promise;
  } finally {
    if (inflightSystemInfo?.promise === promise) inflightSystemInfo = null;
  }
};

/**
 * Triggers a coalesced `/api/system/info` probe when offline state is unknown,
 * respecting a short cooldown after transient failures.
 */
export const ensureOfflineModeResolved = (): void => {
  if (getKnownOfflineMode() !== null) return;
  const key = getRuntimeKey();
  if (inflightSystemInfo && inflightSystemInfo.key === key) return;
  if (lastFailure && lastFailure.key === key && Date.now() - lastFailure.at < SYSTEM_INFO_FAILURE_COOLDOWN_MS) {
    return;
  }
  void fetchSystemInfo().catch(() => {});
};
