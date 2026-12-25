// Model providers: the catalog Pi knows, its refresh, models added by hand,
// and the sign-in state sandbox daemons depend on.
import { isAbsolute, resolve } from 'node:path';

import { isPathInside } from '../../path-inside.js';
import { getSupportedThinkingLevels } from '../thinking-levels.js';
import { createSerialQueue, invalidArgument, isId, SessionDaemonProtocolError } from './ipc-protocol.js';

const REFRESH_TIMEOUT_MS = 15_000;
const MAX_OAUTH_WINDOW_MS = 24 * 60 * 60_000;
/** The API types a provider in models.json can name. */
const SEEDABLE_APIS = new Set(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']);

const isSignedIn = (modelRuntime, providerId) => modelRuntime.getProviderAuthStatus(providerId)?.configured === true;

/** The public host of a model's endpoint. Local model servers are allowed per project, by port. */
const publicHostOf = ({ baseUrl }) => {
  if (!URL.canParse(baseUrl)) return undefined;
  const { protocol, hostname } = new URL(baseUrl);
  const isLocal = hostname === 'localhost' || hostname.endsWith('.localhost') || /^[\d.]+$/.test(hostname) || hostname.startsWith('[');
  return hostname && !isLocal && ['https:', 'http:'].includes(protocol) ? hostname : undefined;
};

/** `modelConfig` is models.json (model-config-store.js). */
export const createPiProviders = ({ agentDir, directories, residency, refresh, modelConfig }) => {
  /**
   * Pi checks sign-ins behind the registration of an extension's provider, so
   * a runtime that just started can call one signed out that is not. Its first
   * answer waits for a check that began after those.
   */
  const checked = new WeakMap();
  const signInsChecked = (modelRuntime) => {
    if (!checked.has(modelRuntime)) checked.set(modelRuntime, modelRuntime.refresh({ allowNetwork: false }).catch(() => {}));
    return checked.get(modelRuntime);
  };

  const list = async (requestedDirectory) => {
    await refresh.applyPending();
    // A folder that was deleted has no models of its own left.
    const requested = await directories.resolveDirectory(requestedDirectory).catch(() => directories.defaultDirectory());
    const { session: { modelRuntime } } = await residency.runtimeFor(directories.outsideSandbox(requested));
    await signInsChecked(modelRuntime);
    const providers = new Map();
    for (const { id, provider: providerId, name, contextWindow, ...model } of modelRuntime.getModels()) {
      if (!providers.has(providerId)) {
        providers.set(providerId, {
          id: providerId,
          label: modelRuntime.getProvider(providerId)?.name ?? providerId,
          authenticated: isSignedIn(modelRuntime, providerId),
          models: [],
        });
      }
      providers.get(providerId).models.push({
        id,
        providerId,
        ...(name ? { label: name } : {}),
        ...(contextWindow ? { contextWindow } : {}),
        ...(model.reasoning ? { supportsThinking: true, thinkingLevels: getSupportedThinkingLevels(model) } : {}),
      });
    }
    return { providers: [...providers.values()] };
  };

  /** Ask every provider for its models, signed in or not, in every runtime. */
  const refreshCatalogs = async (directory) => {
    // Its runtime is the one whose catalog is answered.
    const runtimes = [await residency.runtimeFor(directory), ...residency.list()];
    const modelRuntimes = [...new Set(runtimes.map(({ session }) => session.modelRuntime))];
    const signal = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
    const temporaryKeys = [];
    let configError;
    try {
      for (const modelRuntime of modelRuntimes) {
        for (const { id } of modelRuntime.getProviders()) {
          if (isSignedIn(modelRuntime, id)) continue;
          try {
            await modelRuntime.setRuntimeApiKey(id, 'pichamber-catalog-refresh');
            temporaryKeys.push([modelRuntime, id]);
          } catch {}
        }
      }
      // A provider that does not answer keeps the models it had.
      await Promise.all(modelRuntimes.map((modelRuntime) => modelRuntime.refresh({ allowNetwork: true, force: true, signal })
        .catch((error) => {
          if (error?.code === 'PI_MODEL_CONFIG_INVALID') configError = error;
        })));
    } finally {
      for (const [modelRuntime, id] of temporaryKeys) await Promise.resolve(modelRuntime.removeRuntimeApiKey(id)).catch(() => {});
    }
    if (configError) throw configError;
    return list(directory);
  };
  // Concurrent refreshes of one folder share a run. Others wait: each puts
  // temporary keys into every runtime.
  const refreshes = new Map();
  const oneRefreshAtATime = createSerialQueue();

  /**
   * A runtime to ask about providers for the server's sandbox manager.
   * `exclude` lists the sandboxed projects, whose extensions must not load here.
   */
  const runtimeOutside = async (exclude = []) => {
    if (!Array.isArray(exclude) || exclude.length > 4096 || exclude.some((directory) => typeof directory !== 'string' || !isAbsolute(directory))) {
      throw invalidArgument('The folders to stay out of are invalid.');
    }
    const isAllowed = (directory) => !exclude.some((root) => isPathInside(resolve(root), resolve(directory)));
    const resident = residency.list().find(({ cwd }) => isAllowed(cwd));
    if (resident && exclude.length > 0) return resident;
    const directory = [directories.defaultDirectory(), agentDir].find(isAllowed);
    if (!directory) throw new SessionDaemonProtocolError('PROVIDER_UNAVAILABLE', 'No folder outside the sandboxed projects can answer for the providers.');
    return residency.runtimeFor(directory);
  };

  const modelRuntimeForEdits = async () => {
    const { session: { modelRuntime } } = await residency.runtimeFor();
    if (modelRuntime.getError?.()) throw new SessionDaemonProtocolError('PI_MODEL_CONFIG_INVALID', 'Pi models configuration is invalid.');
    return modelRuntime;
  };
  /** Pi reads models.json when a runtime starts. */
  const answerChange = async (config) => {
    const deferred = await refresh.recreateAll({ providers: true });
    return { config, ...(deferred ? { deferred } : {}) };
  };

  /**
   * What models.json has to say about a provider it does not list yet. Taken
   * from its models only when all of them agree on one endpoint.
   */
  const seedOf = (provider, models) => {
    const apis = new Set(models.map(({ api }) => api));
    const baseUrls = new Set([...models.map(({ baseUrl }) => baseUrl), ...(provider.baseUrl ? [provider.baseUrl] : [])]);
    const [api] = apis;
    const [baseUrl] = baseUrls;
    const label = provider.name?.trim();
    if (apis.size !== 1 || baseUrls.size !== 1 || !SEEDABLE_APIS.has(api) || !isId(label, 256)
      || !isId(baseUrl, 8_192) || !/^https?:\/\//.test(baseUrl)) {
      throw invalidArgument('The provider cannot be seeded from live runtime metadata.');
    }
    return { label, baseUrl: baseUrl.trim(), api };
  };
  const addModel = async ({ providerId, model }) => {
    const modelId = model?.id?.trim?.();
    if (typeof providerId !== 'string' || !modelId) throw invalidArgument('The provider model request is invalid.');
    const modelRuntime = await modelRuntimeForEdits();
    // Pi puts models.json on top of its own providers, but an extension that
    // lists models itself would hide the entry.
    if (modelRuntime.getRegisteredProviderConfig?.(providerId)?.models) {
      throw invalidArgument('Extension-registered providers with explicit models cannot be extended with manual models.');
    }
    const provider = modelRuntime.getProvider(providerId);
    if (!provider) throw new SessionDaemonProtocolError('PROVIDER_NOT_FOUND', 'The requested provider is unavailable.');
    const live = modelRuntime.getModels(providerId);
    const saved = await modelConfig.get(providerId);
    const duplicate = () => invalidArgument('The model already exists for this provider.');
    if ([...live, ...(saved?.models ?? [])].some(({ id }) => id.trim() === modelId)) throw duplicate();
    const seed = saved ? undefined : seedOf(provider, live);
    const config = await modelConfig.addModel({ providerId, model, ...(seed ? { seed } : {}) }).catch((error) => {
      throw error?.code === 'PI_MODEL_DUPLICATE' ? duplicate() : error;
    });
    return answerChange(config);
  };

  return {
    list,
    async refresh(requestedDirectory) {
      await refresh.applyPending();
      const directory = directories.outsideSandbox(resolve(await directories.resolveDirectory(requestedDirectory)));
      if (!refreshes.has(directory)) {
        refreshes.set(directory, oneRefreshAtATime(() => refreshCatalogs(directory)).finally(() => refreshes.delete(directory)));
      }
      return refreshes.get(directory);
    },
    addModel,
    async setModels(payload) {
      await modelRuntimeForEdits();
      return answerChange(await modelConfig.update(payload));
    },
    async readConfig({ providerId }) {
      if (!isId(providerId, 256)) throw invalidArgument('The requested provider is invalid.');
      return { config: await modelConfig.get(providerId) ?? null };
    },
    /** The endpoints of the providers in use: what a sandboxed project may reach by default. */
    async listHosts({ exclude }) {
      const { session: { modelRuntime } } = await runtimeOutside(exclude);
      const hosts = modelRuntime.getModels().filter(({ provider }) => isSignedIn(modelRuntime, provider)).map(publicHostOf);
      return { hosts: [...new Set(hosts.filter(Boolean))].sort() };
    },
    /**
     * Refresh the OAuth tokens that expire soon. A sandbox daemon can only
     * read auth.json, so the server asks here before one starts and after one
     * of its turns failed to refresh. Answers with the providers that failed.
     */
    async refreshTokens({ minValidityMs, exclude }) {
      if (!Number.isSafeInteger(minValidityMs) || minValidityMs < 0 || minValidityMs > MAX_OAUTH_WINDOW_MS) {
        throw invalidArgument('The OAuth refresh window is invalid.');
      }
      const { session: { modelRuntime } } = await runtimeOutside(exclude);
      const ids = [...new Set(modelRuntime.getProviders().map(({ id }) => id))].filter((id) => modelRuntime.isUsingOAuth(id));
      const failed = [];
      for (const id of ids) {
        try {
          await modelRuntime.getAuth(id, { minOAuthValidityMs: minValidityMs });
        } catch {
          failed.push(id);
        }
      }
      return { checked: ids.length, failed };
    },
  };
};
