import { raceSignalAbort } from './concurrency';
import { isCapacitorApp } from './platform';
import { getActiveRelayTunnel } from './relay/runtime-tunnel';
import { TUNNEL_PARSE_BASE } from './relay/tunnel-payloads';
import { buildRuntimeAuthHeaders } from './runtime-auth';
import { getRuntimeUrlResolver, type RuntimeUrlQuery } from './runtime-url';

export interface RuntimeFetchOptions extends RequestInit {
  query?: RuntimeUrlQuery;
}

const shouldResolveApiPath = (input: string): boolean => {
  return input.startsWith('/api/') || input === '/api' || input.startsWith('/auth/') || input === '/auth' || input === '/health';
};

const getCurrentOrigin = (): string => {
  if (typeof window === 'undefined') return '';
  return window.location.origin || '';
};

const isCurrentWindowUrl = (url: URL): boolean => {
  if (typeof window === 'undefined') return false;
  const currentOrigin = getCurrentOrigin();
  if (currentOrigin && url.origin === currentOrigin) return true;
  try {
    const current = new URL(window.location.href || currentOrigin);
    return url.protocol === current.protocol && url.host === current.host;
  } catch {
    return false;
  }
};

const isAbsoluteUrl = (value: string): boolean => /^[a-z][a-z\d+.-]*:\/\//i.test(value);

const appendRuntimeQuery = (url: URL, query?: RuntimeUrlQuery): void => {
  if (!query) return;
  const entries = query instanceof URLSearchParams ? Array.from(query.entries()) : Object.entries(query);
  for (const [key, value] of entries) {
    if (value === null || value === undefined) continue;
    url.searchParams.set(key, String(value));
  }
};

const isActiveRuntimeServiceUrl = (raw: string): boolean => {
  try {
    const url = new URL(raw);
    const apiBase = getRuntimeUrlResolver().api('/api');
    return isAbsoluteUrl(apiBase) && url.origin === new URL(apiBase).origin && shouldResolveApiPath(url.pathname);
  } catch {
    return false;
  }
};

const shouldResolveFetchInput = (input: string): boolean => {
  if (shouldResolveApiPath(input)) return true;
  if (!isAbsoluteUrl(input)) return false;
  try {
    const url = new URL(input);
    return isCurrentWindowUrl(url) && shouldResolveApiPath(url.pathname);
  } catch {
    return false;
  }
};

const buildRuntimeFetchUrlFromAbsolute = (input: string, query?: RuntimeUrlQuery): string => {
  try {
    const url = new URL(input);
    if (!isCurrentWindowUrl(url)) return input;
    const rewritten = buildRuntimeFetchUrl(`${url.pathname}${url.search}`, query);
    if (!isAbsoluteUrl(rewritten) && (url.protocol === 'http:' || url.protocol === 'https:')) {
      appendRuntimeQuery(url, query);
      return url.toString();
    }
    return url.hash ? `${rewritten}${url.hash}` : rewritten;
  } catch {
    return input;
  }
};

const buildRuntimeFetchUrl = (input: string, query?: RuntimeUrlQuery): string => {
  if (input === '/health') return getRuntimeUrlResolver().health(query);
  if (input.startsWith('/auth/') || input === '/auth') return getRuntimeUrlResolver().auth(input, query);
  if (shouldResolveApiPath(input)) return getRuntimeUrlResolver().api(input, query);
  if (isAbsoluteUrl(input)) return buildRuntimeFetchUrlFromAbsolute(input, query);
  return input;
};

const shouldAttachRuntimeAuth = (input: string | URL | Request): boolean => {
  const raw = input instanceof Request ? input.url : input.toString();
  return isAbsoluteUrl(raw) ? isActiveRuntimeServiceUrl(raw) : shouldResolveApiPath(raw);
};

// Headers API only accepts ISO-8859-1 (Latin-1) characters. Any value containing
// characters outside \u0000-\u00FF causes "Failed to construct/set 'Headers':
// String contains non ISO-8859-1 code point." Encode those values so they round-trip
// safely through the browser's Headers API. Directory hints get an explicit marker
// only when encoded, so plain ASCII paths remain compatible with routes that read
// the header directly.
const isLatin1Safe = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0xFF) return false;
  }
  return true;
};

const encodeHeaders = (init?: HeadersInit): Headers => {
  const entries = init instanceof Headers ? [...init.entries()] : Array.isArray(init) ? init : Object.entries(init ?? {});
  return new Headers(entries.map(([key, value]): [string, string] => [key, isLatin1Safe(value) ? value : encodeURIComponent(value)]));
};

const mergeHeaders = (inputHeaders?: HeadersInit, initHeaders?: HeadersInit, attachAuth = true): Headers => {
  const headers = encodeHeaders(inputHeaders);
  encodeHeaders(initHeaders).forEach((value, key) => headers.set(key, value));
  return attachAuth ? buildRuntimeAuthHeaders(headers) : headers;
};

// ── Relay-mode routing ─────────────────────────────────────────────────────
// When the active runtime is a private relay, runtime HTTP does not go to the
// network: it rides the E2EE tunnel. We route exactly the same paths we would
// resolve for a network runtime (/api, /auth, /health) and attach identical
// auth headers; the bearer/url-token semantics are unchanged, only the
// transport differs. Non-runtime requests (external URLs) fall through to the
// real network fetch.
const appendPathQuery = (path: string, query?: RuntimeUrlQuery): string => {
  if (!query) return path;
  const url = new URL(path, TUNNEL_PARSE_BASE);
  appendRuntimeQuery(url, query);
  return `${url.pathname}${url.search}`;
};

const extractRelayPath = (input: string | URL | Request, query?: RuntimeUrlQuery): string | null => {
  const raw = input instanceof Request ? input.url : input.toString();
  if (!isAbsoluteUrl(raw)) {
    if (!shouldResolveApiPath(raw)) return null;
    return appendPathQuery(raw, query);
  }
  try {
    const url = new URL(raw);
    if (!isCurrentWindowUrl(url) || !shouldResolveApiPath(url.pathname)) return null;
    appendRuntimeQuery(url, query);
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
};

/** The request as the relay takes it, or null when it goes to the network. */
const prepareRelayFetch = (
  input: string | URL | Request,
  init: RequestInit,
  query?: RuntimeUrlQuery,
): { url: string; send: () => Promise<Response> } | null => {
  const relay = getActiveRelayTunnel();
  const path = relay ? extractRelayPath(input, query) : null;
  if (!relay || path === null) return null;
  const headers = mergeHeaders(input instanceof Request ? input.headers : undefined, init.headers);
  // A Request goes on itself: the tunnel reads its method, body and signal
  // (streams too), and `new Request(path, input)` throws on a stream body
  // without duplex:'half'.
  return { url: path, send: () => relay.fetch(input instanceof Request ? input : path, { ...init, headers }) };
};

/** The request as it goes over the network. */
const prepareDirectFetch = (
  input: string | URL | Request,
  init: RequestInit,
  query?: RuntimeUrlQuery,
): { url: string; send: () => Promise<Response> } => {
  const target = resolveRuntimeFetchInput(input, query);
  const headers = mergeHeaders(target instanceof Request ? target.headers : undefined, init.headers, shouldAttachRuntimeAuth(target));
  const send = target instanceof Request
    ? () => fetch(new Request(target, { ...init, headers }))
    : () => fetch(target, { ...init, headers });
  // Capacitor's own fetch does not stop when the signal says so.
  const signal = isCapacitorApp() ? init.signal ?? (input instanceof Request ? input.signal : undefined) : undefined;
  return {
    url: target instanceof Request ? target.url : String(target),
    send: signal ? () => raceSignalAbort(send, signal) : send,
  };
};

const resolveRuntimeFetchInput = (input: string | URL | Request, query?: RuntimeUrlQuery): string | URL | Request => {
  if (typeof input === 'string') {
    return buildRuntimeFetchUrl(input, query);
  }

  if (input instanceof URL) {
    return buildRuntimeFetchUrl(input.toString(), query);
  }

  const target = buildRuntimeFetchUrl(input.url, query);
  return target === input.url ? input : new Request(target, input);
};

// ---------------------------------------------------------------------------
// In-flight read coalescing
//
// On cold start multiple data layers can issue the same idempotent Pi reads.
// Coalesce genuinely concurrent requests so they do not needlessly contend with
// session actions; every caller gets an independent `clone()`.
//
// Scope is deliberately tight: GET only, an allowlist of read paths, never an
// event stream, and never a request carrying an AbortSignal (so one caller
// aborting can't cancel the shared fetch for the others). The entry is removed
// as soon as the request settles, so this only ever shares overlapping in-flight
// requests — it never serves a stale/cached response. `runtime` (daemon health)
// is included so concurrent boot probes from the config check, first-attach
// open, and project-less connect merge into one request.
// ---------------------------------------------------------------------------
const COALESCE_READ_PATH = /\/api\/pi\/(health|projects|sessions|providers|resources|runtime|settings)(\b|\/|\?|$)/;
const READ_COALESCE = new Map<string, Promise<Response>>();

const coalesceReadKey = (method: string, url: string, hasSignal: boolean): string | null => {
  if (hasSignal) return null;
  if (method !== 'GET') return null;
  if (url.includes('/event')) return null;
  if (!COALESCE_READ_PATH.test(url)) return null;
  return `GET ${url}`;
};

export const runtimeFetch = async (input: string | URL | Request, init: RuntimeFetchOptions = {}): Promise<Response> => {
  const { query, ...requestInit } = init;
  // Reads are coalesced on both ways: a tunnel is bound by its bandwidth, so
  // one request instead of several matters there most.
  const { url, send } = prepareRelayFetch(input, requestInit, query) ?? prepareDirectFetch(input, requestInit, query);
  const method = String(requestInit.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();

  // A Request always carries a (possibly default) signal; treat any Request, or
  // an explicit init.signal, as "has signal" and skip coalescing for safety.
  const hasSignal = requestInit.signal != null || input instanceof Request;

  const key = coalesceReadKey(method, url, hasSignal);
  if (!key) return send();

  const existing = READ_COALESCE.get(key);
  if (existing) return existing.then((res) => res.clone());

  const pending = send();
  READ_COALESCE.set(key, pending);
  pending.then(
    () => READ_COALESCE.delete(key),
    () => READ_COALESCE.delete(key),
  );
  return pending.then((res) => res.clone());
};

let runtimeFetchBridgeInstalled = false;

export const installRuntimeFetchBridge = (): void => {
  if (runtimeFetchBridgeInstalled || typeof window === 'undefined') return;
  runtimeFetchBridgeInstalled = true;

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const tunneled = prepareRelayFetch(input, init ?? {});
    if (tunneled) return tunneled.send();
    const raw = input instanceof Request ? input.url : String(input);
    const isRewritten = shouldResolveFetchInput(raw);
    if (!isRewritten && !isActiveRuntimeServiceUrl(raw)) return nativeFetch(input, init);
    const target = isRewritten ? buildRuntimeFetchUrl(raw) : raw;
    const headers = mergeHeaders(input instanceof Request ? input.headers : undefined, init?.headers);
    if (!(input instanceof Request)) return nativeFetch(target, { ...init, headers });
    return nativeFetch(new Request(target === input.url ? input : new Request(target, input), { ...init, headers }));
  };
};
