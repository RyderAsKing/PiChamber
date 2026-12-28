import { isRecord } from '@/lib/isRecord';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { fetchSystemInfo, getKnownOfflineMode, subscribeOfflineMode } from '@/lib/system-info';
import type { ModelMetadata } from '@/types';
import type { ProviderModel } from './selection';

const MODELS_DEV_API_URL = 'https://models.dev/api.json';

const buildKey = (providerId: string, modelId: string) => `${providerId.toLowerCase()}/${modelId}`;

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');

const as = <T extends 'string' | 'boolean'>(type: T, value: unknown) =>
  (typeof value === type ? value : undefined) as (T extends 'string' ? string : boolean) | undefined;

/** The catalog, by `provider/model`. Entries of another shape are left out. */
const readCatalog = (payload: unknown): Map<string, ModelMetadata> => {
  const metadata = new Map<string, ModelMetadata>();
  for (const [providerKey, provider] of Object.entries(isRecord(payload) ? payload : {})) {
    if (!isRecord(provider) || !isRecord(provider.models)) continue;
    const providerId = as('string', provider.id) || providerKey;
    for (const [modelId, model] of Object.entries(provider.models)) {
      if (!isRecord(model) || !modelId) continue;
      const { input, output } = isRecord(model.modalities) ? model.modalities : {};
      if ([input, output].some((kinds) => kinds && !isStringArray(kinds))) continue;
      metadata.set(buildKey(providerId, modelId), {
        id: as('string', model.id) || modelId,
        providerId,
        name: as('string', model.name),
        tool_call: as('boolean', model.tool_call),
        reasoning: as('boolean', model.reasoning),
        modalities: { input: input as string[] | undefined, output: output as string[] | undefined },
        cost: isRecord(model.cost) ? model.cost : undefined,
        limit: isRecord(model.limit) ? model.limit : undefined,
        knowledge: as('string', model.knowledge),
        release_date: as('string', model.release_date),
      });
    }
  }
  return metadata;
};

const fetchModelsDevMetadata = async (): Promise<Map<string, ModelMetadata>> => {
  try {
    const response = await fetch(MODELS_DEV_API_URL, {
      signal: AbortSignal.timeout(8000),
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      mode: 'cors',
    });
    if (!response.ok) {
      throw new Error(`Metadata request to ${MODELS_DEV_API_URL} returned status ${response.status}`);
    }
    return readCatalog(await response.json());
  } catch (error: unknown) {
    console.warn(`Failed to fetch model metadata from ${MODELS_DEV_API_URL}:`, error);
    return new Map();
  }
};

let inFlight: Promise<void> | null = null;
let loadGeneration = 0;
// Rendering a model asks for the metadata, so a failed download (offline,
// blocked, timed out) must not restart on every render.
const MODEL_METADATA_FAILURE_COOLDOWN_MS = 30_000;
const SYSTEM_INFO_FAILURE_COOLDOWN_MS = 5_000;
let lastFailureAt: number | null = null;
let lastSystemInfoFailureAt: number | null = null;

// The ~424 KB download waits for an idle moment, so it does not compete with
// startup. Safari and WKWebView have no `requestIdleCallback` and use a timer.
const IDLE_FALLBACK_MS = 1500;
let cancelScheduled: (() => void) | null = null;

subscribeOfflineMode(() => {
  if (getKnownOfflineMode() === false) {
    lastSystemInfoFailureAt = null;
  }
});

export const ensureModelMetadataLoaded = (
  getMetadata: () => Map<string, ModelMetadata>,
  setMetadata: (metadata: Map<string, ModelMetadata>) => void,
): void => {
  if (getMetadata().size > 0 || inFlight) return;
  if (getKnownOfflineMode() === true) return;
  const now = Date.now();
  if (lastFailureAt !== null && now - lastFailureAt < MODEL_METADATA_FAILURE_COOLDOWN_MS) return;
  if (lastSystemInfoFailureAt !== null && now - lastSystemInfoFailureAt < SYSTEM_INFO_FAILURE_COOLDOWN_MS) return;
  const generation = loadGeneration;
  const runtimeKey = getRuntimeKey();
  const task = (async () => {
    let offline = getKnownOfflineMode();
    if (offline === null) {
      try {
        const info = await fetchSystemInfo();
        offline = info.offlineMode === true;
      } catch {
        // Fail closed when `/api/system/info` cannot be reached so offline
        // runtimes never leak requests to models.dev, while allowing recovery
        // after a short cooldown or once system info succeeds.
        if (loadGeneration === generation && getRuntimeKey() === runtimeKey) {
          lastSystemInfoFailureAt = Date.now();
        }
        return;
      }
    }
    if (loadGeneration !== generation || getRuntimeKey() !== runtimeKey || offline) return;
    const metadata = await fetchModelsDevMetadata();
    if (loadGeneration !== generation || getRuntimeKey() !== runtimeKey) return;
    lastFailureAt = metadata.size > 0 ? null : Date.now();
    if (metadata.size > 0) setMetadata(metadata);
  })().finally(() => {
    if (inFlight === task) inFlight = null;
  });
  inFlight = task;
};

export const invalidateModelMetadataLoad = (): void => {
  loadGeneration += 1;
  inFlight = null;
  lastFailureAt = null;
  lastSystemInfoFailureAt = null;
  cancelScheduled?.();
  cancelScheduled = null;
};

export const scheduleModelMetadataLoad = (
  getMetadata: () => Map<string, ModelMetadata>,
  setMetadata: (metadata: Map<string, ModelMetadata>) => void,
): void => {
  if (getMetadata().size > 0 || inFlight || cancelScheduled) return;
  if (getKnownOfflineMode() === true) return;
  const run = (): void => {
    cancelScheduled = null;
    ensureModelMetadataLoaded(getMetadata, setMetadata);
  };
  if (typeof requestIdleCallback === 'function') {
    const handle = requestIdleCallback(run, { timeout: 5000 });
    cancelScheduled = () => cancelIdleCallback(handle);
    return;
  }
  const timer = setTimeout(run, IDLE_FALLBACK_MS);
  cancelScheduled = () => clearTimeout(timer);
};

/** Test-only: reset in-flight and scheduled state between suites. */
export const resetModelMetadataForTests = (): void => {
  invalidateModelMetadataLoad();
};

/** What models.dev says about a model, with the limits Pi runs it at. */
export const resolveModelMetadata = (
  metadata: Map<string, ModelMetadata>,
  providerId: string,
  modelId: string,
  model?: ProviderModel,
): ModelMetadata | undefined => {
  const known = metadata.get(buildKey(providerId, modelId));
  if (!model) return known;
  const limit = { ...known?.limit, ...model.limit };
  return known ? { ...known, limit } : { id: model.id, providerId, name: model.name, reasoning: model.reasoning, limit };
};
