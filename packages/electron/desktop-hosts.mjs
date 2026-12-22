// Saved PiChamber hosts: storage shape, runtime credentials, connection probes,
// password login and pairing redemption.

import { net as electronNet } from 'electron';
import os from 'node:os';

import { APP_VERSION, isDev, shouldUsePackagedUi, state } from './desktop-context.mjs';
import {
  LOCAL_HOST_ID,
  defaultRemoteHost,
  findHost,
  findHostByUrl,
  normalizeHostUrl,
  sameOrigin,
  sanitizeHosts,
  text,
} from './host-records.mjs';
import { sanitizeRuntimeRequestHeaders } from './runtime-request-headers.mjs';
import { mutateSettings, readSettings } from './settings-store.mjs';

// The desktop-local kind grants whole-server device management, so it must
// never be issued to a desktop connecting to someone else's server.
const LOCAL_CLIENT_KIND = 'desktop-local';
const REMOTE_CLIENT_KIND = 'desktop';
const CLIENT_LABEL = 'PiChamber Desktop';
const ENV_OVERRIDE_HOST_ID = '__env';
const REMOTE_BOOT_FAILURES = ['unreachable', 'incompatible', 'wrong-service'];

const isMachineLocalHostname = (hostname) => {
  const clean = hostname.replace(/^\[|\]$/g, '');
  if (['localhost', '127.0.0.1', '::1', '0.0.0.0', '::'].includes(clean)) return true;
  return Object.values(os.networkInterfaces()).flat().some((entry) => entry?.address === clean);
};

const isLocalRuntimeUrl = (targetUrl) => {
  if (sameOrigin(targetUrl, state.localUrl)) return true;
  // The embedded server bound to 0.0.0.0 for LAN access is still THIS
  // machine's server when addressed via any of its own interfaces on the same
  // port — the minted client token must carry the desktop-local kind, or the
  // server's client-create gate rejects it.
  try {
    const target = new URL(targetUrl);
    const local = new URL(state.localUrl);
    const portOf = (url) => url.port || (url.protocol === 'https:' ? '443' : '80');
    return portOf(target) === portOf(local) && isMachineLocalHostname(target.hostname);
  } catch {
    return false;
  }
};

export const envServerUrl = () => normalizeHostUrl(process.env.PICHAMBER_SERVER_URL);

// --- Storage ------------------------------------------------------------------

export const readHostsConfig = () => {
  const settings = readSettings();
  return {
    hosts: sanitizeHosts(settings.desktopHosts),
    defaultHostId: text(settings.desktopDefaultHostId) || null,
    initialHostChoiceCompleted: settings.desktopInitialHostChoiceCompleted === true,
  };
};

export const writeHostsConfig = (config) => mutateSettings((settings) => {
  settings.desktopHosts = sanitizeHosts(config.hosts);
  settings.desktopDefaultHostId = text(config.defaultHostId) || null;
  if (typeof config.initialHostChoiceCompleted === 'boolean') {
    settings.desktopInitialHostChoiceCompleted = config.initialHostChoiceCompleted;
  }
  if (Object.hasOwn(config, 'localClientToken')) {
    const token = text(config.localClientToken);
    if (token) settings.desktopLocalClientToken = token;
    else delete settings.desktopLocalClientToken;
  }
});

// --- Runtime credentials ------------------------------------------------------

export const readLocalClientToken = () => text(readSettings().desktopLocalClientToken);

export const localRuntime = () => ({
  apiBaseUrl: state.localUrl || '',
  clientToken: state.localUrl ? readLocalClientToken() : '',
  requestHeaders: {},
});

/** Stored credentials for a server URL; never another server's token. */
export const storedClientToken = (url, config) => (
  isLocalRuntimeUrl(url) ? readLocalClientToken() : findHostByUrl(config, url)?.clientToken || ''
);

/** The dev server proxies API calls, so its pages use their own origin. */
export const shouldUseDevProxy = (uiUrl, apiBaseUrl) => (
  isDev
  && !shouldUsePackagedUi()
  && Boolean(uiUrl && apiBaseUrl)
  && !sameOrigin(uiUrl, apiBaseUrl)
  && isLocalRuntimeUrl(apiBaseUrl)
);

/** What the renderer is told about how startup resolved its target. */
export const computeBootOutcome = (config, probe = null) => {
  const localAvailable = Boolean(state.localUrl);
  const remoteStatus = REMOTE_BOOT_FAILURES.includes(probe?.status) ? probe.status : 'ok';
  const envTargetUrl = envServerUrl();
  if (envTargetUrl) {
    return { target: 'remote', status: remoteStatus, hostId: ENV_OVERRIDE_HOST_ID, url: envTargetUrl, localAvailable };
  }
  if (!config.defaultHostId) return { target: null, status: 'not-configured', localAvailable };
  if (config.defaultHostId === LOCAL_HOST_ID) {
    return { target: 'local', status: localAvailable ? 'ok' : 'unreachable', localAvailable };
  }
  const host = defaultRemoteHost(config);
  if (!host) return { target: 'remote', status: 'missing', hostId: config.defaultHostId, localAvailable };
  return { target: 'remote', status: remoteStatus, hostId: host.id, url: host.apiUrl || host.url, localAvailable };
};

// --- Probes -------------------------------------------------------------------

const endpoint = (baseUrl, pathname) => {
  const url = new URL(baseUrl);
  url.pathname = `${url.pathname.replace(/\/$/, '')}${pathname}`;
  return url.toString();
};

/** Identity a server reports on its credential-free /health, or ''. */
const readServerId = async (baseUrl, timeoutMs) => {
  try {
    const response = await fetch(endpoint(baseUrl, '/health'), {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json' },
    });
    return response.ok ? text((await response.json()).serverId) : '';
  } catch {
    return '';
  }
};

export const waitForHealth = async (baseUrl, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  let pollMs = 100;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(endpoint(baseUrl, '/health'), { signal: AbortSignal.timeout(Math.min(pollMs * 4, 1500)) });
      if (response.ok) return true;
    } catch {
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    pollMs = Math.min(pollMs * 2, 2000);
  }
  return false;
};

const classifyVersionPayload = (payload) => {
  const compatibility = payload?.compatibility;
  if (payload?.status !== 'ok' || !compatibility || typeof compatibility !== 'object') return 'wrong-service';
  if (!Array.isArray(compatibility.capabilities) || !compatibility.capabilities.includes('api.runtime-url.v1')) {
    return 'incompatible';
  }
  if (compatibility.apiVersion !== 1 || compatibility.minClientApiVersion > 1) return 'update-recommended';
  return 'ok';
};

// Node's fetch ignores the system proxy and certificate store, so a failure
// other than a timeout gets a second try through Chromium's network stack.
const fetchWithSystemFallback = async (url, { headers, timeoutMs }) => {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await fetch(url, { signal, headers });
  } catch (error) {
    if (signal.aborted) throw error;
    return await Promise.race([
      electronNet.fetch(url, { headers }),
      new Promise((_, reject) => setTimeout(() => reject(error), timeoutMs)),
    ]);
  }
};

export const probeHost = async ({ url, timeoutMs = 2_000, clientToken = '', requestHeaders = {}, expectedServerId = '' }) => {
  const versionUrl = endpoint(url, '/api/version');
  const sessionUrl = endpoint(url, '/auth/session');
  const started = Date.now();
  const expected = text(expectedServerId);
  // Identity gate for learned/untrusted addresses: verify the UNAUTHENTICATED
  // /health identity before the token-carrying version fetch, so the bearer
  // token is never sent to a re-assigned address that now belongs to a
  // different machine. Older servers omit serverId from /health; only an
  // explicit mismatch rejects.
  let reportedServerId = expected ? await readServerId(url, timeoutMs) : '';
  const result = (status) => ({
    status,
    latencyMs: Date.now() - started,
    ...(reportedServerId ? { reportedServerId } : {}),
  });
  if (reportedServerId && reportedServerId !== expected) return result('wrong-service');

  const token = text(clientToken);
  const headers = {
    ...sanitizeRuntimeRequestHeaders(requestHeaders),
    Accept: 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const failureStatus = (response) => {
    if (response.status === 401 || response.status === 403) return 'auth';
    return response.ok ? null : 'unreachable';
  };
  try {
    const versionResponse = await fetchWithSystemFallback(versionUrl, { headers, timeoutMs });
    const versionFailure = failureStatus(versionResponse);
    if (versionFailure) return result(versionFailure);
    const payload = await versionResponse.json().catch(() => null);
    // Trust-on-first-use learning source when /health was not checked above:
    // /api/version asserts the same server identity.
    reportedServerId ||= text(payload?.serverId);
    const versionStatus = classifyVersionPayload(payload);
    if (versionStatus !== 'ok') return result(versionStatus);
    return result(failureStatus(await fetchWithSystemFallback(sessionUrl, { headers, timeoutMs })) || 'ok');
  } catch {
    return { status: 'unreachable', latencyMs: Date.now() - started };
  }
};

// F9 trust on first use: a verified PiChamber response without a stored pin
// learns it now, so the next probe enforces it.
export const pinHostServerId = async (hostId, probe) => {
  if (!probe.reportedServerId || !['ok', 'auth', 'update-recommended'].includes(probe.status)) return;
  const config = readHostsConfig();
  const host = findHost(config, hostId);
  if (!host || host.serverId) return;
  host.serverId = probe.reportedServerId;
  await writeHostsConfig(config);
};

// --- Client credentials -------------------------------------------------------

/**
 * Stable per-install id. It is the client dedupe key on remote hosts, so
 * signing in again reuses this desktop's device record.
 */
export const getOrCreateInstallId = async () => {
  if (!text(readSettings().desktopInstallId)) {
    const generated = globalThis.crypto.randomUUID();
    await mutateSettings((settings) => {
      // Keep an id another writer may have persisted meanwhile.
      settings.desktopInstallId = text(settings.desktopInstallId) || generated;
    });
  }
  return text(readSettings().desktopInstallId);
};

// Platform and version are display-only in a server's device list, never used
// for auth decisions.
const clientIdentity = async ({ local = false } = {}) => ({
  ...(local
    ? { clientKind: LOCAL_CLIENT_KIND, dedupeKey: LOCAL_CLIENT_KIND }
    : { clientKind: REMOTE_CLIENT_KIND, dedupeKey: `desktop:${await getOrCreateInstallId()}` }),
  devicePlatform: { darwin: 'macos', win32: 'windows', linux: 'linux' }[process.platform],
  appVersion: APP_VERSION,
});

const postJson = async (url, body, { headers = {}, timeoutMs = 10_000 } = {}) => {
  const response = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { ...headers, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { response, data: await response.json().catch(() => null) };
};

export const loginAndIssueClientToken = async ({ url, password, trustDevice, requestHeaders }) => {
  const baseUrl = normalizeHostUrl(url);
  if (!baseUrl) throw new Error('Invalid URL');
  if (typeof password !== 'string' || !password) throw new Error('Password is required');
  const headers = sanitizeRuntimeRequestHeaders(requestHeaders);
  const identity = await clientIdentity({ local: isLocalRuntimeUrl(baseUrl) });

  const login = await postJson(new URL('/auth/session', baseUrl), {
    password,
    trustDevice: trustDevice === true,
    issueClientToken: true,
    clientLabel: CLIENT_LABEL,
    ...identity,
  }, { headers });
  if (!login.response.ok) return { ok: false, status: login.response.status };
  if (text(login.data?.clientToken)) return { ok: true, token: text(login.data.clientToken) };

  // Older servers only answer with a session cookie; trade it for a token.
  const cookie = login.response.headers.getSetCookie().map((entry) => entry.split(';')[0].trim()).filter(Boolean).join('; ');
  if (!cookie) return { ok: false, status: 401 };
  const issued = await postJson(new URL('/api/client-auth/clients', baseUrl), {
    label: CLIENT_LABEL,
    ...identity,
  }, { headers: { ...headers, Cookie: cookie } });
  if (!issued.response.ok) return { ok: false, status: issued.response.status };
  const token = text(issued.data?.token);
  return token ? { ok: true, token } : { ok: false, status: 500 };
};

/**
 * Redeem a pairing payload at its first reachable address and save the host.
 * Returns the host id, or null when no address answers or the server refuses.
 */
export const redeemPairing = async (pairing) => {
  let serverUrl = null;
  for (const { url } of pairing.candidates) {
    if (serverUrl) break;
    const response = await fetch(endpoint(url, '/health'), { signal: AbortSignal.timeout(3_500) }).catch(() => null);
    if (response?.ok) serverUrl = url;
  }
  if (!serverUrl) return null;

  const { response, data } = await postJson(endpoint(serverUrl, '/api/client-auth/pairing/redeem'), {
    pairingId: pairing.pairingId,
    secret: pairing.secret,
    clientLabel: CLIENT_LABEL,
    deviceName: CLIENT_LABEL,
    ...await clientIdentity(),
  }, { timeoutMs: 8_000 });
  const clientToken = response.ok ? text(data?.clientToken) : '';
  if (!clientToken) return null;

  const config = readHostsConfig();
  const existing = findHostByUrl(config, serverUrl);
  const host = {
    ...existing,
    id: existing?.id || `host-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    label: pairing.label,
    url: serverUrl,
    apiUrl: serverUrl,
    clientToken,
    // F9 trust on first use. A failed read leaves the record unpinned.
    serverId: existing?.serverId || await readServerId(serverUrl, 5_000),
  };
  await writeHostsConfig({
    hosts: existing ? config.hosts.map((entry) => entry === existing ? host : entry) : [host, ...config.hosts],
    defaultHostId: config.defaultHostId || host.id,
    initialHostChoiceCompleted: true,
  });
  return host.id;
};
