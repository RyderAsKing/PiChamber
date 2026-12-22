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

// Returns null for entries that can't be stored: no id, the reserved 'local',
// or no http(s) address.
const sanitizeHost = (entry) => {
  const id = text(entry?.id);
  const url = normalizeHostUrl(entry?.url);
  if (!id || id === LOCAL_HOST_ID || !url) return null;

  const clientToken = text(entry.clientToken);
  const requestHeaders = sanitizeRuntimeRequestHeaders(entry.requestHeaders);
  // Pinned server identity (F9): verified at pairing redemption or first
  // verified connect, enforced on later probes before the bearer is sent.
  // Records of older versions omit it, or hold it under `relay`.
  const serverId = (text(entry.serverId) || text(entry.relay?.serverId)).slice(0, 256);
  return {
    id,
    label: text(entry.label) || url,
    url,
    apiUrl: normalizeHostUrl(entry.apiUrl) || url,
    ...(clientToken ? { clientToken } : {}),
    ...(Object.keys(requestHeaders).length > 0 ? { requestHeaders } : {}),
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

/** Runtime of a saved host. */
export const hostRuntime = (host) => ({
  apiBaseUrl: host.apiUrl,
  clientToken: host.clientToken || '',
  requestHeaders: host.requestHeaders || {},
});
