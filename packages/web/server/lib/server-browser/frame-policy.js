import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';

import { isServerNetworkHost } from '../security/server-network-host.js';

// Tells the "This device" browser, which shows pages in an iframe, whether a
// public site refuses to be shown inside another page (X-Frame-Options or a
// CSP frame-ancestors directive). An iframe cannot see why a page stayed
// blank, so the server asks the site. Only public addresses are checked:
// the server's own network is not reached, and a device's `localhost` is
// not the server's anyway.

const TIMEOUT_MS = 5_000;
const MAX_REDIRECTS = 5;
const CACHE_MS = 60_000;
const MAX_CACHE = 200;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

const DEFAULT_PORTS = { 'http:': '80', 'https:': '443' };
const portOf = (url) => url.port || DEFAULT_PORTS[url.protocol] || '';

const headerValues = (value) => {
  if (Array.isArray(value)) return value.flatMap((entry) => String(entry).split(','));
  return typeof value === 'string' ? value.split(',') : [];
};

/** The `frame-ancestors` source lists of every CSP policy that has one. */
const parseFrameAncestors = (header) => {
  const lists = [];
  // Node joins repeated headers with ", ", which also separates policies.
  for (const policy of headerValues(header)) {
    for (const directive of policy.split(';')) {
      const [name, ...sources] = directive.trim().split(/\s+/);
      if (name?.toLowerCase() === 'frame-ancestors') {
        lists.push(sources.filter(Boolean));
        break;
      }
    }
  }
  return lists;
};

const schemeAllows = (sourceScheme, ancestor) => (
  sourceScheme === ancestor.protocol || (sourceScheme === 'http:' && ancestor.protocol === 'https:')
);

/** Whether one CSP source expression matches the embedding page's origin. */
const sourceMatches = (source, ancestor, target) => {
  const lower = source.toLowerCase();
  if (lower === "'self'") return ancestor.origin === target.origin;
  if (lower === '*') return ancestor.protocol === 'http:' || ancestor.protocol === 'https:';
  if (/^[a-z][a-z0-9+.-]*:$/.test(lower)) return schemeAllows(lower, ancestor);
  const match = /^(?:([a-z][a-z0-9+.-]*:)\/\/)?(\*\.)?([a-z0-9.-]+|\*)(?::(\d+|\*))?(?:\/.*)?$/.exec(lower);
  if (!match) return false;
  const [, scheme, wildcard, host, port] = match;
  if (!schemeAllows(scheme || target.protocol, ancestor)) return false;
  const ancestorHost = ancestor.hostname.toLowerCase();
  const isHost = wildcard ? ancestorHost.endsWith(`.${host}`) : host === '*' || host === ancestorHost;
  if (!isHost) return false;
  if (port === '*') return true;
  const expected = port || DEFAULT_PORTS[scheme || target.protocol] || '';
  return portOf(ancestor) === expected;
};

/**
 * Whether a response with these headers may be shown in an iframe on
 * `ancestor`, following Chrome: frame-ancestors wins over
 * X-Frame-Options. Returns `refused` only for an unambiguous refusal.
 */
const frameVerdict = ({ headers, target, ancestor }) => {
  const lists = parseFrameAncestors(headers['content-security-policy']);
  if (lists.length > 0) {
    const allowed = lists.every((list) => list.some((source) => sourceMatches(source, ancestor, target)));
    return allowed ? { framing: 'allowed' } : { framing: 'refused', reason: 'frame-ancestors' };
  }
  const values = new Set(headerValues(headers['x-frame-options']).map((value) => value.trim().toLowerCase()).filter(Boolean));
  // Different values together refuse, as soon as one of them is known.
  const refused = values.size > 1
    ? ['deny', 'sameorigin', 'allowall'].some((value) => values.has(value))
    : values.has('deny') || (values.has('sameorigin') && ancestor.origin !== target.origin);
  return refused ? { framing: 'refused', reason: 'x-frame-options' } : { framing: 'allowed' };
};

const isPublicUrl = (url) => (url.protocol === 'http:' || url.protocol === 'https:') && !isServerNetworkHost(url.hostname);

/**
 * A DNS lookup that refuses names resolving to the server's own network, so
 * a public-looking name cannot reach it (also on the connection itself).
 */
export const createPublicLookup = (lookup = dns.lookup) => (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (addresses.length === 0 || addresses.some((entry) => isServerNetworkHost(entry.address))) {
      return callback(Object.assign(new Error(`${hostname} resolves to the server's network`), { code: 'ESERVERNETWORK' }));
    }
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
};

const defaultFetchHeaders = (lookup) => (url) => new Promise((resolve, reject) => {
  const client = url.protocol === 'https:' ? https : http;
  const request = client.request(url, {
    method: 'GET',
    agent: false,
    lookup,
    timeout: TIMEOUT_MS,
    headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml', 'sec-fetch-dest': 'iframe' },
  }, (response) => {
    resolve({ status: response.statusCode || 0, headers: response.headers });
    response.destroy();
  });
  request.on('timeout', () => request.destroy(new Error('timed out')));
  request.on('error', reject);
  request.end();
});

/**
 * Checks sites for framing refusals, following redirects and caching
 * answers for a minute. Anything it cannot check is `unknown`, never a
 * refusal.
 */
export const createFramePolicyChecker = ({
  fetchHeaders = defaultFetchHeaders(createPublicLookup()),
  now = Date.now,
} = {}) => {
  const cache = new Map();

  const resolve = async (startUrl, ancestorOrigin) => {
    let url = new URL(startUrl);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!isPublicUrl(url)) return { framing: 'unknown' };
      const { status, headers } = await fetchHeaders(url);
      if (!REDIRECTS.has(status) || !headers.location) return frameVerdict({ headers, target: url, ancestor: new URL(ancestorOrigin) });
      url = new URL(headers.location, url);
    }
    return { framing: 'unknown' };
  };

  return {
    async check(rawUrl, rawOrigin) {
      let url;
      let origin;
      try {
        url = new URL(rawUrl);
        origin = new URL(rawOrigin).origin;
      } catch {
        return { framing: 'unknown' };
      }
      if (!isPublicUrl(url) || origin === 'null') return { framing: 'unknown' };
      const key = `${url.toString()}\n${origin}`;
      const cached = cache.get(key);
      if (cached && now() - cached.at < CACHE_MS) return cached.result;
      const result = await resolve(url.toString(), origin).catch(() => ({ framing: 'unknown' }));
      cache.set(key, { at: now(), result });
      if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
      return result;
    },
  };
};
