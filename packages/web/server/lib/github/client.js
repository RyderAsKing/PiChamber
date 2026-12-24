/** Native-fetch REST + GraphQL client (§3.3, §5.1). See DOCUMENTATION.md. */

import { createTtlCache } from '../ttl-cache.js';
import { failed, rateLimited, redactSecret, unavailable } from './errors.js';

const REQUEST_TIMEOUT_MS = 8000;
const ETAG_CACHE_ENTRIES = 300;
const ETAG_TTL_MS = 24 * 60 * 60_000;
const MAX_ERROR_MESSAGE_CHARS = 300;

/** Where each supported host answers. github.com only: Enterprise is not offered. */
const API_ORIGINS = { 'github.com': 'https://api.github.com' };

export const isSupportedHost = (host) => Object.hasOwn(API_ORIGINS, String(host || '').trim().toLowerCase());

/** Full media type: responses include `body_html` (server-sanitized,
 * signed image URLs) alongside `body`. Detail/comment reads use this;
 * list summaries stay body-free. Signed image URLs expire (~5 min), far
 * above the 15 s these reads are cached (see DOCUMENTATION.md). */
export const FULL_ACCEPT = 'application/vnd.github.full+json';

const parseRetryAt = (headers) => {
  const seconds = Number.parseFloat(headers.get('retry-after'));
  if (seconds >= 0) return Date.now() + Math.min(seconds, 3600) * 1000;
  const resetSeconds = Number.parseFloat(headers.get('x-ratelimit-reset'));
  if (resetSeconds > 0) return Math.max(resetSeconds * 1000, Date.now() + 1000);
  return Date.now() + 60_000;
};

const isRateLimit = (status, headers, message) => (status === 403 || status === 429) && (
  headers.get('x-ratelimit-remaining') === '0'
  || headers.get('retry-after') !== null
  || /rate limit|secondary|abuse/i.test(message)
);

const parseScopeNames = (message, headers) => {
  const accepted = headers.get('x-accepted-github-permissions');
  const scopes = accepted
    ? accepted.split(/[,;]/).map((scope) => scope.trim()).filter(Boolean)
    : [...message.matchAll(/`([\w:,-]+)`/g)].map(([, scope]) => scope);
  return [...new Set(scopes)].slice(0, 8);
};

const parseJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** GitHub's own words: its message, with the first detail when it lists some. */
const messageOf = (text) => {
  const body = parseJson(text);
  const detail = Array.isArray(body?.errors)
    ? body.errors.map((entry) => entry?.message).find((message) => typeof message === 'string' && message)
    : undefined;
  const parts = [body?.message, detail].filter((part) => typeof part === 'string' && part);
  return parts.join(': ') || text;
};

/** A message fit for an error: one short line without the token. */
const safeMessage = (message, { token }) => {
  const line = redactSecret(String(message), token).replace(/\s+/g, ' ').trim();
  return line.length > MAX_ERROR_MESSAGE_CHARS ? `${line.slice(0, MAX_ERROR_MESSAGE_CHARS)}…` : line;
};

const failureOf = async (response, credential, operation) => {
  const { status, headers } = response;
  const { host } = credential;
  const message = messageOf(await response.text().catch(() => ''));
  const shown = safeMessage(message, credential);
  if (isRateLimit(status, headers, shown)) return rateLimited(parseRetryAt(headers));
  if (status === 401) return unavailable('gh-unauthenticated');
  if (status === 403 && /scope|permission|resource not accessible|not accessible by/i.test(message)) {
    return unavailable('scope-missing', { scopes: parseScopeNames(message, headers), host });
  }
  if (status === 403 || status === 404) return unavailable('no-access', { host });
  if (status === 422 && shown) return failed(`GitHub rejected the request: ${shown}`);
  if (status >= 500) return failed(`GitHub is temporarily unavailable (HTTP ${status} during ${operation}).`);
  return failed(shown ? `GitHub request failed during ${operation}: ${shown}` : `GitHub request failed during ${operation} (HTTP ${status}).`);
};

const graphqlFailureOf = (error, credential, operation) => {
  const { host } = credential;
  const message = safeMessage(error?.message || 'GraphQL error', credential);
  if (/rate limit/i.test(message)) return rateLimited(Date.now() + 60_000);
  if (error?.type === 'NOT_FOUND' || /not found|could not resolve/i.test(message)) return unavailable('no-access', { host });
  if (/scope|permission|forbidden/i.test(message)) return unavailable('scope-missing', { host });
  return failed(`GitHub request failed during ${operation}: ${message}`);
};

export const createGitHubClient = ({ fetchImpl = globalThis.fetch } = {}) => {
  const etags = createTtlCache({ ttlMs: ETAG_TTL_MS, maxEntries: ETAG_CACHE_ENTRIES });

  /** Sends one request to the API of the credential's own host and nowhere else. */
  const send = async (credential, { method, path, query = {}, body, accept, etag, operation }) => {
    if (!isSupportedHost(credential.host)) throw unavailable('not-github', { host: credential.host });
    const origin = API_ORIGINS[credential.host];
    const url = new URL(`${origin}${path}`);
    if (url.origin !== origin) throw unavailable('not-github', { host: credential.host });
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }
    const answerFrom = (address) => fetchImpl(address.toString(), {
      method,
      headers: new Headers({
        Accept: accept,
        Authorization: `Bearer ${credential.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'PiChamber',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(etag ? { 'If-None-Match': etag } : {}),
      }),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: 'manual',
    });
    try {
      const response = await answerFrom(url);
      const location = response.headers.get('location');
      if (method !== 'GET' || ![301, 302, 307].includes(response.status) || !location) return response;
      // A renamed or transferred repository. Followed once, and only on the
      // same host: the request carries the token.
      const moved = new URL(location, url);
      return moved.origin === origin ? await answerFrom(moved) : response;
    } catch (error) {
      throw failed(['TimeoutError', 'AbortError'].includes(error?.name)
        ? `GitHub request timed out during ${operation}.`
        : `Could not reach GitHub during ${operation}.`);
    }
  };

  /** One REST request; answers the parsed body. */
  const request = async ({ credential, method = 'GET', path, query, body, accept = 'application/vnd.github+json', operation }) => {
    const etagKey = `${credential.fingerprint}:${path}:${JSON.stringify(query)}:${accept}`;
    const known = method === 'GET' ? etags.peekStale(etagKey)?.value : undefined;
    const response = await send(credential, { method, path, query, body, accept, etag: known?.etag, operation });
    if (response.status === 304 && known) return known.body;
    if (!response.ok) throw await failureOf(response, credential, operation);
    const text = await response.text();
    const parsed = text ? parseJson(text) ?? text : null;
    const etag = response.headers.get('etag');
    if (method === 'GET' && etag) etags.set(etagKey, { etag, body: parsed });
    return parsed;
  };

  /** A REST request about one repository; `path` follows `/repos/owner/name`. */
  const repoRequest = (credential, repo, path, operation, options) => (
    request({ credential, path: `/repos/${repo.owner}/${repo.repo}${path}`, operation, ...options })
  );

  /** One GraphQL request; answers its `data`. */
  const graphql = async (credential, query, variables, operation) => {
    const response = await send(credential, {
      method: 'POST', path: '/graphql', body: { query, variables }, accept: 'application/vnd.github+json', operation,
    });
    if (!response.ok) throw await failureOf(response, credential, operation);
    const parsed = parseJson(await response.text());
    if (parsed === undefined) throw failed(`GitHub returned an unreadable response during ${operation}.`);
    if (parsed?.errors?.length > 0) throw graphqlFailureOf(parsed.errors[0], credential, operation);
    return parsed?.data ?? null;
  };

  return { request, repoRequest, graphql };
};
