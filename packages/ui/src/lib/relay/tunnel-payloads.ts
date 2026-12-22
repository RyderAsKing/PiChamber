import type {
  TunnelHttpResponsePayload,
  TunnelStreamAbortPayload,
  TunnelWsClosePayload,
} from './protocol';
import { isRecord } from '../isRecord';

const isStringRecord = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every((entry) => typeof entry === 'string');

export const isHttpResponsePayload = (value: unknown): value is TunnelHttpResponsePayload =>
  isRecord(value) && typeof value.status === 'number' && isStringRecord(value.headers);

export const isStreamAbortPayload = (value: unknown): value is TunnelStreamAbortPayload =>
  isRecord(value) && typeof value.reason === 'string';

export const isWsClosePayload = (value: unknown): value is TunnelWsClosePayload =>
  isRecord(value) && typeof value.code === 'number' && typeof value.reason === 'string';

/** A base for parsing origin-relative URLs. Only the path and query are read; it is never fetched. */
export const TUNNEL_PARSE_BASE = 'http://tunnel.invalid';

/** Extracts `pathname?search` from an absolute or relative WS/HTTP URL. */
export const wsUrlToTunnelPath = (url: string): string => {
  try {
    const parsed = new URL(url, TUNNEL_PARSE_BASE);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
};

interface NormalizedTunnelRequest {
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  body: AsyncIterable<Uint8Array> | Uint8Array[] | null;
  signal?: AbortSignal;
}

// A ReadableStream cannot be iterated directly in Safari.
async function* streamChunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** Flattens `fetch`'s arguments into what a tunnel request carries. */
export const normalizeTunnelRequest = async (
  input: string | URL | Request,
  init: RequestInit = {},
): Promise<NormalizedTunnelRequest> => {
  const request = input instanceof Request ? input : null;
  const headers = new Headers(request?.headers);
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));

  const source = init.body !== undefined ? init.body : request?.body ?? null;
  let body: NormalizedTunnelRequest['body'] = null;
  if (source instanceof ReadableStream) {
    body = streamChunks(source);
  } else if (source !== null) {
    // Response writes a body the way fetch would, and names the content type
    // it chose (FormData's boundary). For a string that is only a guess.
    const written = new Response(source);
    const contentType = typeof source === 'string' ? null : written.headers.get('content-type');
    if (contentType && !headers.has('content-type')) headers.set('content-type', contentType);
    body = [new Uint8Array(await written.arrayBuffer())];
  }

  const url = new URL(request?.url ?? input.toString(), TUNNEL_PARSE_BASE);
  return {
    method: (init.method || request?.method || 'GET').toUpperCase(),
    path: url.pathname,
    query: url.search.slice(1),
    headers: Object.fromEntries(headers.entries()),
    body,
    signal: init.signal ?? request?.signal,
  };
};
