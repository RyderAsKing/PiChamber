import { refreshRuntimeUrlAuthToken, setRuntimeAuthApiBaseUrl, setRuntimeBearerToken, setRuntimeExtraHeaders } from '@/lib/runtime-auth';
import { configureRuntimeUrlResolver } from '@/lib/runtime-url';
import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';
import {
  activateRelayTunnel,
  deactivateRelayTunnel,
  getActiveRelayTunnel,
  type RelayRuntimeDescriptor,
} from '@/lib/relay/runtime-tunnel';

export { getActiveRelayTunnel };

export type RuntimeEndpointChangedDetail = {
  apiBaseUrl: string;
  previousApiBaseUrl: string;
  runtimeKey: string;
  previousRuntimeKey: string;
};

const RUNTIME_ENDPOINT_CHANGED_EVENT = 'pichamber:runtime-endpoint-changed';
const RUNTIME_ENDPOINT_WILL_CHANGE_EVENT = 'pichamber:runtime-endpoint-will-change';

let activeApiBaseUrl = '';
let activeRuntimeKey = '';
let runtimeEndpointGeneration = 0;

export const getRuntimeEndpointGeneration = (): number => {
  hydratePersistedRuntime();
  return runtimeEndpointGeneration;
};

const LAST_RUNTIME_STORAGE_KEY = 'pichamber:lastRuntimeEndpoint.v1';

const readPersistedRuntime = (): { apiBaseUrl: string; runtimeKey: string } | null => {
  try {
    const raw = getDeferredSafeStorage().getItem(LAST_RUNTIME_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { apiBaseUrl?: unknown; runtimeKey?: unknown };
    const apiBaseUrl = typeof parsed.apiBaseUrl === 'string' ? parsed.apiBaseUrl.trim() : '';
    const runtimeKey = typeof parsed.runtimeKey === 'string' ? parsed.runtimeKey.trim() : '';
    if (!apiBaseUrl || !runtimeKey) return null;
    if (runtimeKey === 'mobile-disconnected') return null;
    return { apiBaseUrl, runtimeKey };
  } catch {
    return null;
  }
};

const persistLastRuntimeEndpoint = (apiBaseUrl: string, runtimeKey: string): void => {
  try {
    const storage = getDeferredSafeStorage();
    if (runtimeKey === 'mobile-disconnected' || !apiBaseUrl) {
      storage.removeItem(LAST_RUNTIME_STORAGE_KEY);
      return;
    }
    storage.setItem(LAST_RUNTIME_STORAGE_KEY, JSON.stringify({ apiBaseUrl, runtimeKey }));
  } catch {
    // Best-effort cache — full storage must never break runtime switching.
  }
};

const hydratePersistedRuntime = (): void => {
  if (activeApiBaseUrl || activeRuntimeKey) return;
  if (typeof window === 'undefined') return;
  const persisted = readPersistedRuntime();
  if (!persisted) return;
  activeApiBaseUrl = persisted.apiBaseUrl;
  activeRuntimeKey = persisted.runtimeKey;
  try {
    (window as typeof window & { __PICHAMBER_API_BASE_URL__?: string }).__PICHAMBER_API_BASE_URL__ = persisted.apiBaseUrl;
  } catch { /* read-only contextBridge */ }
  // The URL-token base is left alone here: until the restore installs this
  // runtime's bearer through `switchRuntimeEndpoint`, a mint would send the
  // app's own local bearer to the restored server.
  configureRuntimeUrlResolver({ apiBaseUrl: persisted.apiBaseUrl, realtimeBaseUrl: persisted.apiBaseUrl });
};

const setWindowRuntimeValue = <K extends '__PICHAMBER_API_BASE_URL__' | '__PICHAMBER_CLIENT_TOKEN__' | '__PICHAMBER_RUNTIME_HEADERS__'>(
  runtimeWindow: typeof window & {
    __PICHAMBER_API_BASE_URL__?: string;
    __PICHAMBER_CLIENT_TOKEN__?: string;
    __PICHAMBER_RUNTIME_HEADERS__?: Record<string, string>;
  },
  key: K,
  value: (typeof runtimeWindow)[K],
): void => {
  try {
    runtimeWindow[key] = value;
  } catch {
    // Electron preload exposes some initial globals through contextBridge, which
    // makes them read-only. Runtime switching must still update in-memory state.
  }
};

const normalizeRuntimeUrlKey = (value: string): string => {
  try {
    const url = new URL(value);
    url.hash = '';
    url.search = '';
    // Normalise pathname so root `/` becomes empty and no path ends with `/`.
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    // url.toString() still appends `/` when pathname is `/`; strip it
    // so every key uses the bare-origin form: `url:https://example.com`.
    return `url:${url.toString().replace(/\/+$/, '')}`;
  } catch {
    return `url:${value.trim().replace(/\/+$/, '') || 'default'}`;
  }
};

const readInjectedApiBaseUrl = (): string => {
  if (typeof window === 'undefined') return '';
  const injected = (window as typeof window & { __PICHAMBER_API_BASE_URL__?: string }).__PICHAMBER_API_BASE_URL__;
  return typeof injected === 'string' ? injected.trim() : '';
};

const readInjectedLocalOrigin = (): string => {
  if (typeof window === 'undefined') return '';
  const injected = (window as typeof window & { __PICHAMBER_LOCAL_ORIGIN__?: string }).__PICHAMBER_LOCAL_ORIGIN__;
  return typeof injected === 'string' ? injected.trim() : '';
};

const sameOrigin = (left: string, right: string): boolean => {
  if (!left || !right) return false;
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
};

export const getRuntimeApiBaseUrl = (): string => {
  hydratePersistedRuntime();
  return activeApiBaseUrl || readInjectedApiBaseUrl();
};

// `getRuntimeKey` keys caches, stores, and persisted state across the whole UI,
// so it runs on store reads, event handling, and render paths. Before the
// runtime endpoint is explicitly initialised, every call re-derived the key by
// trimming two injected globals and constructing three `URL` objects, which
// made this one of the most expensive functions during streaming.
//
// The result depends only on `activeApiBaseUrl` and the two injected globals,
// and `switchRuntimeEndpoint` writes the injected API base URL at runtime, so
// the cache is validated against the raw, untrimmed values. That comparison
// allocates nothing and still recomputes the moment any input changes.
let cachedRuntimeKey = '';
let cachedActiveApiBaseUrl: string | null = null;
let cachedRawApiBaseUrl: string | undefined;
let cachedRawLocalOrigin: string | undefined;

const readRawRuntimeGlobal = (key: '__PICHAMBER_API_BASE_URL__' | '__PICHAMBER_LOCAL_ORIGIN__'): string | undefined => {
  if (typeof window === 'undefined') return undefined;
  const value = (window as typeof window & {
    __PICHAMBER_API_BASE_URL__?: string;
    __PICHAMBER_LOCAL_ORIGIN__?: string;
  })[key];
  return typeof value === 'string' ? value : undefined;
};

export const getRuntimeKey = (): string => {
  hydratePersistedRuntime();
  if (activeRuntimeKey) return activeRuntimeKey;

  const rawApiBaseUrl = readRawRuntimeGlobal('__PICHAMBER_API_BASE_URL__');
  const rawLocalOrigin = readRawRuntimeGlobal('__PICHAMBER_LOCAL_ORIGIN__');
  if (
    cachedActiveApiBaseUrl === activeApiBaseUrl
    && cachedRawApiBaseUrl === rawApiBaseUrl
    && cachedRawLocalOrigin === rawLocalOrigin
  ) {
    return cachedRuntimeKey;
  }

  const apiBaseUrl = getRuntimeApiBaseUrl();
  cachedRuntimeKey = sameOrigin(apiBaseUrl, readInjectedLocalOrigin())
    ? 'local'
    : normalizeRuntimeUrlKey(apiBaseUrl);
  cachedActiveApiBaseUrl = activeApiBaseUrl;
  cachedRawApiBaseUrl = rawApiBaseUrl;
  cachedRawLocalOrigin = rawLocalOrigin;
  return cachedRuntimeKey;
};

export const initializeRuntimeEndpoint = (options: { apiBaseUrl?: string | null; runtimeKey?: string | null } = {}): void => {
  // Prefer the last explicitly chosen runtime over the injected default.
  hydratePersistedRuntime();
  if (activeApiBaseUrl || activeRuntimeKey) {
    return;
  }

  const apiBaseUrl = options.apiBaseUrl?.trim() || readInjectedApiBaseUrl();
  if (!apiBaseUrl) {
    return;
  }

  activeApiBaseUrl = apiBaseUrl;
  activeRuntimeKey = options.runtimeKey?.trim() || (sameOrigin(apiBaseUrl, readInjectedLocalOrigin()) ? 'local' : normalizeRuntimeUrlKey(apiBaseUrl));
};

export const switchRuntimeEndpoint = (options: { apiBaseUrl: string; clientToken?: string | null; runtimeKey?: string | null; requestHeaders?: Record<string, string> | null; relay?: RelayRuntimeDescriptor | null }): void => {
  const apiBaseUrl = options.apiBaseUrl.trim();
  const previousApiBaseUrl = getRuntimeApiBaseUrl();
  const previousRuntimeKey = getRuntimeKey();
  const runtimeKey = options.runtimeKey?.trim() || normalizeRuntimeUrlKey(apiBaseUrl);
  // Selection generation (mobile retention #10): every explicit endpoint change
  // (including explicit disconnect to `mobile-disconnected` and same-key
  // reconnects) invalidates in-flight background probes. Runtime identity alone
  // cannot catch a disconnect/reconnect flap back to the same key — the
  // generation can.
  runtimeEndpointGeneration += 1;
  persistLastRuntimeEndpoint(apiBaseUrl, runtimeKey);
  const detail = { apiBaseUrl, previousApiBaseUrl, runtimeKey, previousRuntimeKey };
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<RuntimeEndpointChangedDetail>(RUNTIME_ENDPOINT_WILL_CHANGE_EVENT, { detail }));
  }
  activeApiBaseUrl = apiBaseUrl;
  activeRuntimeKey = runtimeKey;
  if (typeof window !== 'undefined') {
    const runtimeWindow = window as typeof window & {
      __PICHAMBER_API_BASE_URL__?: string;
      __PICHAMBER_CLIENT_TOKEN__?: string;
      __PICHAMBER_RUNTIME_HEADERS__?: Record<string, string>;
    };
    setWindowRuntimeValue(runtimeWindow, '__PICHAMBER_API_BASE_URL__', apiBaseUrl);
    setWindowRuntimeValue(runtimeWindow, '__PICHAMBER_CLIENT_TOKEN__', options.clientToken || undefined);
    setWindowRuntimeValue(runtimeWindow, '__PICHAMBER_RUNTIME_HEADERS__', options.requestHeaders || undefined);
  }
  configureRuntimeUrlResolver({ apiBaseUrl, realtimeBaseUrl: apiBaseUrl });
  setRuntimeAuthApiBaseUrl(apiBaseUrl);
  setRuntimeExtraHeaders(options.requestHeaders || null);
  setRuntimeBearerToken(options.clientToken || null);
  // Relay mode routes runtime HTTP/WS through an E2EE tunnel instead of the
  // network. Activate the tunnel BEFORE minting the url token, since the mint
  // itself rides the tunnel (runtimeFetch -> tunnel.fetch).
  if (options.relay) {
    activateRelayTunnel(options.relay);
  } else {
    deactivateRelayTunnel();
  }
  void refreshRuntimeUrlAuthToken(apiBaseUrl).catch(() => {});
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<RuntimeEndpointChangedDetail>(RUNTIME_ENDPOINT_CHANGED_EVENT, {
      detail,
    }));
  }
};

export const subscribeRuntimeEndpointWillChange = (callback: (detail: RuntimeEndpointChangedDetail) => void): (() => void) => {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    callback((event as CustomEvent<RuntimeEndpointChangedDetail>).detail);
  };
  window.addEventListener(RUNTIME_ENDPOINT_WILL_CHANGE_EVENT, listener);
  return () => window.removeEventListener(RUNTIME_ENDPOINT_WILL_CHANGE_EVENT, listener);
};

export const subscribeRuntimeEndpointChanged = (callback: (detail: RuntimeEndpointChangedDetail) => void): (() => void) => {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    callback((event as CustomEvent<RuntimeEndpointChangedDetail>).detail);
  };
  window.addEventListener(RUNTIME_ENDPOINT_CHANGED_EVENT, listener);
  return () => window.removeEventListener(RUNTIME_ENDPOINT_CHANGED_EVENT, listener);
};
