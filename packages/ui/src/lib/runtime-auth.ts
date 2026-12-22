import { getActiveRelayTunnel } from '@/lib/relay/runtime-tunnel';

let runtimeBearerToken = '';
let runtimeExtraHeaders: Record<string, string> = {};
let runtimeUrlAuthToken = '';
let runtimeUrlAuthTokenExpiresAt = 0;
let runtimeUrlAuthRefreshPromise: Promise<string> | null = null;
let runtimeAuthGeneration = 0;
// The active runtime's API base, set by runtime switching. The injected
// `__PICHAMBER_API_BASE_URL__` global cannot stand in for it: on every desktop
// launch it names the app's own local server, while the window restores the
// remote server it last used. A token minted from the global is then signed by
// the wrong server and the remote rejects it.
let runtimeAuthApiBaseUrl = '';

const URL_AUTH_REFRESH_SKEW_MS = 10_000;

const isReservedRuntimeExtraHeaderName = (name: string): boolean => name.toLowerCase() === 'authorization';

const sanitizeRuntimeExtraHeaders = (headers: Record<string, string> | null | undefined): Record<string, string> => {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers || {})) {
    const name = key.trim();
    const headerValue = value.trim();
    if (name && headerValue && !isReservedRuntimeExtraHeaderName(name)) next[name] = headerValue;
  }
  return next;
};

const runtimeExtraHeadersEqual = (left: Record<string, string>, right: Record<string, string>): boolean => {
  const leftEntries = Object.entries(left);
  if (leftEntries.length !== Object.keys(right).length) return false;
  return leftEntries.every(([key, value]) => right[key] === value);
};

const normalizeBearerToken = (token: string | null | undefined): string => {
  if (typeof token !== 'string') return '';
  return token.trim();
};

const readInjectedBearerToken = (): string => {
  if (typeof window === 'undefined') return '';
  const injected = (window as typeof window & { __PICHAMBER_CLIENT_TOKEN__?: string }).__PICHAMBER_CLIENT_TOKEN__;
  return normalizeBearerToken(injected);
};

const readInjectedApiBaseUrl = (): string => {
  if (typeof window === 'undefined') return '';
  const injected = (window as typeof window & { __PICHAMBER_API_BASE_URL__?: string }).__PICHAMBER_API_BASE_URL__;
  return typeof injected === 'string' ? injected.trim() : '';
};

const buildAuthUrl = (apiBaseUrl: string | null | undefined, path: string): string => {
  const base = typeof apiBaseUrl === 'string' && apiBaseUrl.trim()
    ? apiBaseUrl.trim()
    : runtimeAuthApiBaseUrl || readInjectedApiBaseUrl();
  if (!base) return path;
  try {
    return new URL(path, `${base.replace(/\/+$/, '')}/`).toString();
  } catch {
    return path;
  }
};

export const clearRuntimeUrlAuthToken = (expectedToken?: string): void => {
  if (expectedToken !== undefined && normalizeBearerToken(expectedToken) !== runtimeUrlAuthToken) return;
  runtimeUrlAuthToken = '';
  runtimeUrlAuthTokenExpiresAt = 0;
};

const resetRuntimeAuthGeneration = (): void => {
  runtimeAuthGeneration += 1;
  runtimeUrlAuthRefreshPromise = null;
  clearRuntimeUrlAuthToken();
  // Credentials changed: if a consumer is active, re-mint promptly.
  scheduleUrlAuthRefresh();
};

// Names the server that mints URL tokens for callers that pass no base. A URL
// token is only valid on the server that signed it, so every mint must follow
// the active runtime, and the proactive refresh drops a base it was given for
// the previous one. Set it only together with that runtime's bearer: a mint
// sends the bearer to this base, so a base that runs ahead of its bearer hands
// one server's credential to another.
export const setRuntimeAuthApiBaseUrl = (apiBaseUrl: string | null | undefined): void => {
  const next = typeof apiBaseUrl === 'string' ? apiBaseUrl.trim() : '';
  if (next === runtimeAuthApiBaseUrl) return;
  runtimeAuthApiBaseUrl = next;
  urlAuthApiBaseUrl = null;
};

export const setRuntimeBearerToken = (token: string | null | undefined): void => {
  runtimeBearerToken = normalizeBearerToken(token);
  resetRuntimeAuthGeneration();
};

export const setRuntimeExtraHeaders = (headers: Record<string, string> | null | undefined): void => {
  // These headers are for runtime HTTP fetches and URL-token minting. Browser-owned
  // realtime transports (EventSource/WebSocket) cannot attach arbitrary headers.
  const next = sanitizeRuntimeExtraHeaders(headers);
  if (runtimeExtraHeadersEqual(runtimeExtraHeaders, next)) return;
  runtimeExtraHeaders = next;
  resetRuntimeAuthGeneration();
};

export const getRuntimeExtraHeadersSync = (): Record<string, string> => {
  if (Object.keys(runtimeExtraHeaders).length > 0) return runtimeExtraHeaders;
  if (typeof window === 'undefined') return {};
  const injected = (window as typeof window & { __PICHAMBER_RUNTIME_HEADERS__?: Record<string, string> }).__PICHAMBER_RUNTIME_HEADERS__;
  return injected && typeof injected === 'object' ? sanitizeRuntimeExtraHeaders(injected) : {};
};

export const getRuntimeBearerTokenSync = (): string => runtimeBearerToken || readInjectedBearerToken();

const setRuntimeUrlAuthToken = (token: string | null | undefined, expiresAt: number | null | undefined): void => {
  const normalized = normalizeBearerToken(token);
  if (!normalized || typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
    clearRuntimeUrlAuthToken();
    return;
  }
  const previous = runtimeUrlAuthToken;
  runtimeUrlAuthToken = normalized;
  runtimeUrlAuthTokenExpiresAt = expiresAt;
  // Notify only on a real replacement (existing token swapped for a fresh one),
  // not on the initial mint, so consumers remount token-bearing assets only
  // when the URL token actually changed underneath them.
  if (previous && previous !== normalized) {
    notifyRuntimeUrlAuthListeners();
  }
};

const readValidRuntimeUrlAuthTokenSync = (): string => {
  if (!runtimeUrlAuthToken || runtimeUrlAuthTokenExpiresAt <= Date.now() + URL_AUTH_REFRESH_SKEW_MS) {
    clearRuntimeUrlAuthToken();
    return '';
  }
  return runtimeUrlAuthToken;
};

export const getRuntimeUrlAuthTokenSync = (): string => {
  const token = readValidRuntimeUrlAuthTokenSync();
  if (!token && (getRuntimeBearerTokenSync() || typeof window !== 'undefined')) {
    void refreshRuntimeUrlAuthToken().catch(() => {});
  }
  return token;
};

// Performs the actual network mint and swaps the new token in atomically (the
// previous token stays valid until `setRuntimeUrlAuthToken` replaces it — no
// empty-token window). Concurrent callers share one in-flight request.
const mintRuntimeUrlAuthToken = (apiBaseUrl?: string | null): Promise<string> => {
  if (runtimeUrlAuthRefreshPromise) return runtimeUrlAuthRefreshPromise;
  const generation = runtimeAuthGeneration;

  const refreshPromise = (async () => {
    const headers = buildRuntimeAuthHeaders();
    // In relay mode the mint must ride the tunnel, not the network: there is no
    // reachable network base URL. Same auth headers, same route, tunneled.
    const relay = getActiveRelayTunnel();
    const response = relay
      ? await relay.fetch('/auth/url-token', { method: 'POST', headers })
      : await fetch(buildAuthUrl(apiBaseUrl, '/auth/url-token'), {
          method: 'POST',
          headers,
          credentials: 'include',
        });
    if (!response.ok) {
      if (generation === runtimeAuthGeneration) {
        clearRuntimeUrlAuthToken();
      }
      throw new Error(`Failed to mint runtime URL auth token (${response.status})`);
    }
    const payload = await response.json().catch(() => null) as { token?: unknown; expiresAt?: unknown; expiresInMs?: unknown } | null;
    const token = typeof payload?.token === 'string' ? payload.token.trim() : '';
    // `expiresAt` is on the server's clock, which may be off from this one, so
    // count the lifetime from now. Older servers send only `expiresAt`.
    const expiresAt = typeof payload?.expiresInMs === 'number'
      ? Date.now() + payload.expiresInMs
      : typeof payload?.expiresAt === 'number' ? payload.expiresAt : 0;
    if (generation !== runtimeAuthGeneration) {
      throw new Error('Runtime URL auth token response is stale');
    }
    setRuntimeUrlAuthToken(token, expiresAt);
    if (!runtimeUrlAuthToken) {
      throw new Error('Runtime URL auth token response was invalid');
    }
    return runtimeUrlAuthToken;
  })();
  const trackedPromise = refreshPromise.finally(() => {
    if (runtimeUrlAuthRefreshPromise === trackedPromise) {
      runtimeUrlAuthRefreshPromise = null;
    }
  });
  runtimeUrlAuthRefreshPromise = trackedPromise;

  return runtimeUrlAuthRefreshPromise;
};

// Returns a valid token without a network call, minting only when the current
// token is missing or already inside the skew window.
export const refreshRuntimeUrlAuthToken = async (apiBaseUrl?: string | null): Promise<string> => {
  const existing = readValidRuntimeUrlAuthTokenSync();
  if (existing) return existing;
  return mintRuntimeUrlAuthToken(apiBaseUrl);
};

// ── Proactive URL auth token refresh ──────────────────────────────────────
// The url token has a short server TTL. Instead of each consumer minting on its
// own timer (and clearing the shared token, which 401s other consumers during
// the refetch), a single scheduler refreshes it just before the skew window —
// but only while at least one consumer is active, so we never poll
// /auth/url-token in the background when nothing needs the token.
let urlAuthConsumerCount = 0;
let urlAuthRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let urlAuthApiBaseUrl: string | null = null;
const urlAuthListeners = new Set<() => void>();
const URL_AUTH_PROACTIVE_BUFFER_MS = 5_000;
const URL_AUTH_RETRY_MS = 1_000;
const URL_AUTH_MAX_RETRY_MS = 30_000;

const notifyRuntimeUrlAuthListeners = (): void => {
  for (const listener of urlAuthListeners) {
    try {
      listener();
    } catch {
      // A listener throwing must not break the refresh loop.
    }
  }
};

const clearUrlAuthRefreshTimer = (): void => {
  if (urlAuthRefreshTimer !== null) {
    clearTimeout(urlAuthRefreshTimer);
    urlAuthRefreshTimer = null;
  }
};

// Refresh before the skew window so the old token is still valid when the new
// one swaps in. With no token yet (expiry 0), that is now.
const msUntilUrlAuthRefresh = (): number =>
  runtimeUrlAuthTokenExpiresAt - URL_AUTH_REFRESH_SKEW_MS - URL_AUTH_PROACTIVE_BUFFER_MS - Date.now();

// `failures` counts the requests in a row that got no token: each waits longer,
// so an unreachable server is not asked in a tight loop.
const scheduleUrlAuthRefresh = (failures = 0): void => {
  clearUrlAuthRefreshTimer();
  if (urlAuthConsumerCount <= 0 || typeof window === 'undefined') return;

  const delay = failures > 0
    ? Math.min(URL_AUTH_RETRY_MS * 2 ** (failures - 1), URL_AUTH_MAX_RETRY_MS)
    : Math.max(0, msUntilUrlAuthRefresh());

  urlAuthRefreshTimer = setTimeout(() => {
    urlAuthRefreshTimer = null;
    if (urlAuthConsumerCount <= 0) return;
    void mintRuntimeUrlAuthToken(urlAuthApiBaseUrl).then(
      // A token that is already due, as with an older server whose clock runs behind,
      // counts as a failure, or it would be replaced at once, for ever.
      () => scheduleUrlAuthRefresh(msUntilUrlAuthRefresh() > 0 ? 0 : failures + 1),
      () => {
        // A change of server has scheduled its own request meanwhile.
        if (urlAuthRefreshTimer === null) scheduleUrlAuthRefresh(failures + 1);
      },
    );
  }, delay);
};

// Register an active url-token consumer. While any consumer is held, the token
// is proactively refreshed before it expires. Returns a release function;
// the proactive loop stops once the last consumer releases.
export const acquireRuntimeUrlAuthToken = (apiBaseUrl?: string | null): (() => void) => {
  if (typeof apiBaseUrl === 'string' && apiBaseUrl.trim()) {
    urlAuthApiBaseUrl = apiBaseUrl.trim();
  }
  urlAuthConsumerCount += 1;
  scheduleUrlAuthRefresh();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    urlAuthConsumerCount = Math.max(0, urlAuthConsumerCount - 1);
    if (urlAuthConsumerCount === 0) {
      clearUrlAuthRefreshTimer();
    }
  };
};

// Subscribe to url-token *replacements* (an existing token swapped for a fresh
// one). Fires only on a real change — not the initial mint — so consumers can
// remount token-bearing assets without churning on first load. Returns an
// unsubscribe function.
export const subscribeRuntimeUrlAuthToken = (listener: () => void): (() => void) => {
  urlAuthListeners.add(listener);
  return () => {
    urlAuthListeners.delete(listener);
  };
};

export const buildRuntimeAuthHeaders = (headers?: HeadersInit): Headers => {
  const next = new Headers(headers);
  for (const [key, value] of Object.entries(getRuntimeExtraHeadersSync())) {
    if (!next.has(key)) next.set(key, value);
  }
  const token = getRuntimeBearerTokenSync();
  if (token && !next.has('Authorization')) next.set('Authorization', `Bearer ${token}`);
  return next;
};

// ---------------------------------------------------------------------------
// Auth-expired notification
//
// Long-lived transports (the Pi event stream) stop retrying on a known
// authorization failure and notify the mounted auth flow through this window
// event. The gate controller decides what the user sees; local work is never
// cleared by the notification. The event carries no credentials or reasons
// that could leak token state. Mobile retention reuses it for the established
// auth-invalid repair path without entering the bounded network retry loop.
// ---------------------------------------------------------------------------

const RUNTIME_AUTH_EXPIRED_EVENT = 'pichamber:auth-expired';

export const notifyRuntimeAuthExpired = (): void => {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(RUNTIME_AUTH_EXPIRED_EVENT));
};

export const subscribeRuntimeAuthExpired = (listener: () => void): (() => void) => {
  if (typeof window === 'undefined') return () => undefined;
  window.addEventListener(RUNTIME_AUTH_EXPIRED_EVENT, listener);
  return () => {
    window.removeEventListener(RUNTIME_AUTH_EXPIRED_EVENT, listener);
  };
};
