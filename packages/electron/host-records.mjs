// Saved host records and the URL helpers shared by host storage, navigation
// guards and deep links. No Electron import, so they stay unit-testable.

import { sanitizeRuntimeRequestHeaders } from './runtime-request-headers.mjs';

export const LOCAL_HOST_ID = 'local';

/** Trimmed string, or '' for anything else. */
export const text = (value) => typeof value === 'string' ? value.trim() : '';

/** Canonical http(s) URL without a fragment, or null. */
export const normalizeHostUrl = (raw) => {
  try {
    const url = new URL(String(raw || '').trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
};

/**
 * Whether two URLs share a real origin. Schemes without one (`file:`, custom
 * protocols) all report the origin "null" and never match.
 */
export const sameOrigin = (left, right) => {
  try {
    const { origin } = new URL(left);
    return origin !== 'null' && origin === new URL(right).origin;
  } catch {
    return false;
  }
};

// A relay host is reached over the E2EE tunnel: it has no http(s) apiUrl, only a
// { relayUrl (ws/wss), serverId, hostEncPubJwk } descriptor. The relay grant is a
// one-time pairing artifact and is never persisted.
const sanitizeRelay = (value) => {
  const relayUrl = text(value?.relayUrl);
  const serverId = text(value?.serverId);
  const jwk = value?.hostEncPubJwk;
  if (!/^wss?:\/\//i.test(relayUrl) || !URL.canParse(relayUrl) || !serverId) return null;
  // Minimal EC public JWK shape check so a malformed descriptor is rejected at
  // storage time instead of surfacing later as a tunnel handshake failure.
  if (![jwk?.kty, jwk?.crv, jwk?.x].every((field) => typeof field === 'string')) return null;
  return { relayUrl, serverId, hostEncPubJwk: jwk };
};

// A host may carry a direct HTTP transport, a relay transport, or both (direct
// on the home network, relay away). Returns null for entries that can't be
// stored: no id, the reserved 'local', or no usable transport.
const sanitizeHost = (entry) => {
  const id = text(entry?.id);
  if (!id || id === LOCAL_HOST_ID) return null;
  const relay = sanitizeRelay(entry.relay);
  const directUrl = normalizeHostUrl(entry.url);
  if (!directUrl && !relay) return null;

  const url = directUrl || `relay://${relay.serverId}`;
  const clientToken = text(entry.clientToken);
  const requestHeaders = sanitizeRuntimeRequestHeaders(entry.requestHeaders);
  // Pinned direct-server identity (F9): verified at pairing redemption or
  // first verified connect, enforced on later direct probes before the
  // bearer is sent. Older records omit it and keep working.
  const serverId = directUrl ? text(entry.serverId).slice(0, 256) : '';
  return {
    id,
    label: text(entry.label) || url,
    url,
    ...(directUrl ? { apiUrl: normalizeHostUrl(entry.apiUrl) || directUrl } : {}),
    ...(clientToken ? { clientToken } : {}),
    ...(Object.keys(requestHeaders).length > 0 ? { requestHeaders } : {}),
    ...(relay ? { relay } : {}),
    ...(serverId ? { serverId } : {}),
  };
};

export const sanitizeHosts = (hosts) => Array.isArray(hosts) ? hosts.map(sanitizeHost).filter(Boolean) : [];

export const findHost = (config, hostId) => config.hosts.find((host) => host.id === hostId);

/** The saved remote host the app opens by default, if any. */
export const defaultRemoteHost = (config) => findHost(config, config.defaultHostId);

export const findHostByUrl = (config, url) => (
  config.hosts.find((host) => url === host.url || url === host.apiUrl)
);

/** What a page that is not the local UI may know about a saved host: never its credentials. */
export const withoutCredentials = ({ clientToken: _token, requestHeaders: _headers, ...host }) => host;

/** Direct HTTP runtime of a saved host; its API base is '' for a relay-only host. */
export const hostRuntime = (host) => ({
  apiBaseUrl: host.apiUrl || '',
  clientToken: host.clientToken || '',
  requestHeaders: host.requestHeaders || {},
});

/**
 * Runtime for a window opened on a saved host. A host with a relay leg gets no
 * fixed API base: the renderer picks the transport (direct first, E2EE tunnel
 * fallback) from the relay host id, so it is not stranded away from home.
 */
export const hostWindowRuntime = (host) => host.relay
  ? { ...hostRuntime(host), apiBaseUrl: '', relayHostId: host.id }
  : hostRuntime(host);
