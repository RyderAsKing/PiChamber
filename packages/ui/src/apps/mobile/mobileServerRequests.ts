import { errorMessage } from '@/lib/errorMessage';
import { recordMobileDiagnostic } from '@/lib/mobile-error-log';
import { isCapacitorApp } from '@/lib/platform';
import {
  MOBILE_CONNECT_TIMEOUT_MS,
  MOBILE_NATIVE_HTTP_TIMEOUT_MS,
  RELAY_CONNECT_TIMEOUT_MS,
  raceWithTimeout,
  type LiveTransport,
  type MobileFetchResponse,
} from './mobileConnectionTypes';

export const logConnect = (
  step: string,
  detail: { status?: number | string | null; reason?: string; result?: string } & Record<string, unknown> = {}
): void => {
  console.info('[mobile-connect]', step, JSON.stringify(detail));
  recordMobileDiagnostic('connect', {
    code: step,
    status: typeof detail.status === 'number' ? detail.status : undefined,
    detail: detail.reason ?? detail.result,
  });
};

const logRequestFailure = (via: string, url: string, error: unknown): void => {
  const reason = errorMessage(error);
  console.warn('[mobile-connect]', `${via} failed`, JSON.stringify({ url, error: reason }));
};

const parseMaybeJson = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
};

const nativeHttpRequest = async (
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number
): Promise<MobileFetchResponse | null> => {
  if (!isCapacitorApp()) return null;
  try {
    const { CapacitorHttp } = await import('@capacitor/core');
    const response = await CapacitorHttp.request({
      url,
      method: init?.method || 'GET',
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      data: parseMaybeJson(init?.body ?? undefined),
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
    });
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      json: async () => parseMaybeJson(response.data),
    };
  } catch (error) {
    logRequestFailure('native-http', url, error);
    return null;
  }
};

/** Asks through the phone's own HTTP first, then through the page's fetch with the time that is left. */
const requestWithTimeout = async (
  url: string,
  init?: RequestInit,
  totalTimeoutMs = MOBILE_CONNECT_TIMEOUT_MS
): Promise<MobileFetchResponse | null> => {
  const startedAt = Date.now();
  const nativeTimeoutMs = Math.min(MOBILE_NATIVE_HTTP_TIMEOUT_MS, totalTimeoutMs);
  const native = await raceWithTimeout(
    nativeTimeoutMs,
    nativeHttpRequest(url, init, nativeTimeoutMs)
  );
  if (native) return native;

  const controller = new AbortController();
  return raceWithTimeout<MobileFetchResponse>(
    Math.max(500, totalTimeoutMs - (Date.now() - startedAt)),
    fetch(url, { ...init, signal: controller.signal }).catch((error) => {
      logRequestFailure('browser-fetch', url, error);
      return null;
    }),
    () => controller.abort()
  );
};

/** Posts JSON to the server a live transport was just opened to. */
export const postJson = (
  transport: LiveTransport,
  path: string,
  body: Record<string, unknown>,
  credentials?: RequestCredentials
): Promise<MobileFetchResponse | null> => {
  const init: RequestInit = {
    method: 'POST',
    credentials,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  };
  return transport.kind === 'relay'
    ? raceWithTimeout<MobileFetchResponse>(RELAY_CONNECT_TIMEOUT_MS, transport.tunnel.fetch(path, init))
    : requestWithTimeout(`${transport.url}${path}`, init);
};

export const bearerHeaders = (token: string | undefined): HeadersInit | undefined =>
  token ? { Authorization: `Bearer ${token}` } : undefined;

export const fetchDirectSession = (
  url: string,
  token: string | undefined,
  timeoutMs?: number
): Promise<MobileFetchResponse | null> =>
  requestWithTimeout(
    `${url}/auth/session`,
    { method: 'GET', credentials: token ? 'omit' : 'include', headers: bearerHeaders(token) },
    timeoutMs
  );

/**
 * Outcome of a session check. 'needs-login' means the server answered and
 * refused the credential (401, or `authenticated: false` with auth enabled);
 * 'unreachable' covers no answer, a timeout, or any other failure.
 */
export type SessionCheck = {
  result: 'valid' | 'needs-login' | 'unreachable';
  /** Set when the server says it asks nobody to sign in. */
  authDisabled?: boolean;
  scope?: unknown;
};

export const checkSession = async (response: MobileFetchResponse | null): Promise<SessionCheck> => {
  if (response?.status === 401) return { result: 'needs-login' };
  if (!response || (!response.ok && response.status !== 404)) return { result: 'unreachable' };
  const payload = (await response.json().catch(() => null)) as {
    authenticated?: unknown;
    disabled?: unknown;
    scope?: unknown;
  } | null;
  const authDisabled = payload?.disabled === true;
  return {
    result: payload?.authenticated === false && !authDisabled ? 'needs-login' : 'valid',
    authDisabled,
    scope: payload?.scope,
  };
};

type ServerIdentity = { reachable: boolean; status: number | null; serverId?: string };

/** Asks a direct address which server it is, without any credential. */
export const identifyServer = async (url: string, timeoutMs?: number): Promise<ServerIdentity> => {
  const health = await requestWithTimeout(`${url}/health`, { method: 'GET' }, timeoutMs);
  if (!health?.ok) return { reachable: false, status: health?.status ?? null };
  const payload = (await health.json().catch(() => null)) as { serverId?: unknown } | null;
  const serverId = typeof payload?.serverId === 'string' ? payload.serverId.trim() : '';
  return { reachable: true, status: health.status, ...(serverId && { serverId }) };
};

/** Older servers omit serverId from /health: only an explicit mismatch rejects, so old records keep working. */
export const isOtherServer = ({ serverId }: ServerIdentity, expected: string | null | undefined): boolean =>
  Boolean(serverId && expected && serverId !== expected);
