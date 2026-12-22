import { isRecord } from '@/lib/isRecord';
import { markStartupTrace, measureStartupTrace } from '@/lib/startupTrace';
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

let inFlight: Promise<Map<string, ModelMetadata>> | null = null;
// Metadata reads during render (`getModelMetadata`) trigger the load, so a
// failed download (offline, CSP/CORS block, 8 s abort) must not restart on
// every render. After a failure, further triggers wait out this cooldown;
// an explicit cache invalidation clears it.
const MODEL_METADATA_FAILURE_COOLDOWN_MS = 30_000;
let lastFailureAt: number | null = null;

// Idle-deferred trigger so the ~424 KB models.dev download starts after
// first paint instead of competing with startup requests and main-thread
// work inside `loadProviders`. Single scheduled trigger (deduped); the idle
// callback itself calls `ensureModelMetadataLoaded`, which dedupes against
// an in-flight or completed load, so an on-demand load before idle fires
// means the later idle trigger does not refetch.
//
// Runtime intent: `requestIdleCallback` exists in Chromium (web, desktop
// Electron) and Firefox, but not in Safari/WKWebView (hosted mobile,
// Capacitor iOS) — those fall back to `setTimeout(…, 1500)`. The timeout
// option on the idle path guarantees the load still fires on a busy tab.
const IDLE_FALLBACK_MS = 1500;
let cancelScheduled: (() => void) | null = null;

export const ensureModelMetadataLoaded = (
  getMetadata: () => Map<string, ModelMetadata>,
  setMetadata: (metadata: Map<string, ModelMetadata>) => void,
): void => {
  if (getMetadata().size > 0 || inFlight) return;
  if (lastFailureAt !== null && Date.now() - lastFailureAt < MODEL_METADATA_FAILURE_COOLDOWN_MS) return;
  markStartupTrace('modelsMetadata:queued');
  inFlight = measureStartupTrace('modelsMetadata', fetchModelsDevMetadata)
    .then((metadata) => {
      if (metadata.size > 0) {
        lastFailureAt = null;
        markStartupTrace('modelsMetadata:set', { entries: metadata.size });
        setMetadata(metadata);
      } else {
        lastFailureAt = Date.now();
      }
      return metadata;
    })
    .catch(() => {
      lastFailureAt = Date.now();
      return new Map<string, ModelMetadata>();
    })
    .finally(() => {
      inFlight = null;
    });
};

export const invalidateModelMetadataLoad = (): void => {
  inFlight = null;
  lastFailureAt = null;
};

export const scheduleModelMetadataLoad = (
  getMetadata: () => Map<string, ModelMetadata>,
  setMetadata: (metadata: Map<string, ModelMetadata>) => void,
): void => {
  if (getMetadata().size > 0 || inFlight || cancelScheduled) return;
  markStartupTrace('modelsMetadata:scheduledIdle');
  const run = (): void => {
    cancelScheduled = null;
    markStartupTrace('modelsMetadata:idleFired');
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
  inFlight = null;
  lastFailureAt = null;
  cancelScheduled?.();
  cancelScheduled = null;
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
