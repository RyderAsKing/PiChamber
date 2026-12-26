import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeKey } from '@/lib/runtime-switch';

export interface SystemInfo {
  pichamberVersion?: string;
  offlineMode?: boolean;
}

const SYSTEM_INFO_TTL_MS = 30_000;

let cachedSystemInfo: { key: string; info: SystemInfo; expiresAt: number } | null = null;
let inflightSystemInfo: { key: string; promise: Promise<SystemInfo> } | null = null;
let cacheGeneration = 0;

export const resetSystemInfoCache = (): void => {
  cacheGeneration += 1;
  cachedSystemInfo = null;
  inflightSystemInfo = null;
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
    const response = await runtimeFetch('/api/system/info', {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      throw new Error(`System info responded with ${response.status}`);
    }
    const raw = (await response.json()) as { pichamberVersion?: unknown; offlineMode?: unknown } | null;
    const info: SystemInfo = {
      ...(typeof raw?.pichamberVersion === 'string' && raw.pichamberVersion.trim().length > 0
        ? { pichamberVersion: raw.pichamberVersion.trim() }
        : {}),
      offlineMode: raw?.offlineMode === true,
    };
    if (!options?.fresh && cacheGeneration === generation && getRuntimeKey() === key) {
      cachedSystemInfo = { key, info, expiresAt: Date.now() + SYSTEM_INFO_TTL_MS };
    }
    return info;
  })();
  if (!options?.fresh) inflightSystemInfo = { key, promise };
  try {
    return await promise;
  } finally {
    if (inflightSystemInfo?.promise === promise) inflightSystemInfo = null;
  }
};
