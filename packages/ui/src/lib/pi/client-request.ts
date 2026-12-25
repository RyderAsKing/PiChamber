/** One JSON request to `/api/pi/`: timeout, retry, stable errors, and refusing answers from a server the app has left. */

import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeKey } from '@/lib/runtime-switch';
import type { PiError } from './protocol';

const DEFAULT_TIMEOUT_MS = 30_000;
const TRANSIENT_RETRY_DELAY_MS = 300;

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class PiRequestError extends Error {
  readonly code: string;
  readonly status?: number;
  /** The server's reason code, for `SANDBOX_UNAVAILABLE`. */
  readonly reason?: string;
  /** What is wrong with a refused sandbox profile (`INVALID_SANDBOX_PROFILE`). */
  readonly messages?: string[];
  constructor(code: string, message?: string, status?: number, reason?: string, messages?: unknown) {
    super(message ?? `Pi request failed: ${code}`);
    this.name = 'PiRequestError';
    this.code = code;
    if (status !== undefined) this.status = status;
    if (typeof reason === 'string') this.reason = reason;
    if (Array.isArray(messages)) this.messages = messages.filter((entry): entry is string => typeof entry === 'string');
  }
}

/** The error an unsuccessful response carries, or `fallbackCode` when it has none. */
export const errorOfResponse = async (response: Response, fallbackCode: string): Promise<PiRequestError> => {
  const body = (await response.json().catch(() => null)) as { error?: PiError } | null;
  const error = body?.error;
  return new PiRequestError(error?.code ?? fallbackCode, error?.message, response.status, error?.reason, error?.messages);
};

/** Per-call scope. */
export interface PiClientScope {
  /** Canonical directory the session belongs to. */
  directory?: string;
  /** Runtime key captured at call time so a runtime switch can reject stale work. */
  runtimeKey?: string;
  /** Daemon lifetime a queued send was written for. Other sends use the
   *  latest one the client has verified. */
  streamEpoch?: string;
  /** `listResources` only: read again instead of reusing a recent answer. */
  reload?: boolean;
}

/** Refuse work for a server the app has left. */
export const assertRuntimeUnchanged = (runtimeKey: string | undefined): void => {
  if (runtimeKey && runtimeKey !== getRuntimeKey()) {
    throw new PiRequestError('DAEMON_UNAVAILABLE', 'Runtime changed during request');
  }
};

export interface RequestOptions {
  body?: unknown;
  /** An undefined or empty value is left out of the URL. */
  query?: Record<string, string | number | undefined>;
  /**
   * Ask once more after a lost connection or a daemon that is restarting.
   * On for GET. Every other call goes out once, because the server may have
   * done the work before its answer was lost; the ones that turn this on
   * come to the same when they are done twice: they only read, say what a
   * session should be (a name, a model, stopped), or carry a number the
   * daemon drops repeats by.
   */
  retry?: boolean;
  timeoutMs?: number;
}

const queryString = (query: RequestOptions['query'] = {}): string => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  return params.size > 0 ? `?${params}` : '';
};

const isTransient = (error: unknown): boolean => {
  if (error instanceof PiRequestError) {
    return error.status === 503 && (error.code === 'DAEMON_UNAVAILABLE' || error.code === 'DAEMON_TIMEOUT');
  }
  return !(error instanceof DOMException && error.name === 'AbortError');
};

export const request = async <TResponse>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  scope?: PiClientScope,
  { body, query, retry = method === 'GET', timeoutMs = DEFAULT_TIMEOUT_MS }: RequestOptions = {},
): Promise<TResponse> => {
  const runtimeKey = scope?.runtimeKey;
  assertRuntimeUnchanged(runtimeKey);
  const url = `/api/pi${path}${queryString(query)}`;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  for (let retriesLeft = retry ? 1 : 0; ; retriesLeft -= 1) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await runtimeFetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) throw await errorOfResponse(response, 'DAEMON_REQUEST_FAILED');
      const result = response.status === 204 ? undefined : await response.json();
      assertRuntimeUnchanged(runtimeKey);
      return result as TResponse;
    } catch (error) {
      if (!isTransient(error) || retriesLeft === 0) throw error;
    } finally {
      clearTimeout(timeoutId);
    }
    await wait(TRANSIENT_RETRY_DELAY_MS);
    assertRuntimeUnchanged(runtimeKey);
  }
};
