import { isCapacitorApp } from '@/lib/platform';
import { adoptRelayTunnel, isRelayModeActive } from '@/lib/relay/runtime-tunnel';
import { createRelayTunnelClient } from '@/lib/relay/tunnel-client';
import { getRuntimeBearerTokenSync, setRuntimeBearerToken } from '@/lib/runtime-auth';
import { runtimeFetch } from '@/lib/runtime-fetch';
import {
  getRuntimeApiBaseUrl,
  getRuntimeEndpointGeneration,
  getRuntimeKey,
  switchRuntimeEndpoint,
} from '@/lib/runtime-switch';
import { recordMobileDiagnostic } from '@/lib/mobile-error-log';
import type { PairingEndpointCandidate } from '@/lib/connectionPayload';
import {
  CANDIDATE_REFRESH_DELAY_MS,
  MOBILE_CONNECT_TIMEOUT_MS,
  MOBILE_FAST_PROBE_TIMEOUT_MS,
  MOBILE_NATIVE_HTTP_TIMEOUT_MS,
  RELAY_CONNECT_TIMEOUT_MS,
  RELAY_FAST_PROBE_TIMEOUT_MS,
  RELAY_RACE_HEADSTART_MS,
  raceWithTimeout,
  type AutoConnectOutcome,
  type CandidateRefreshResult,
  type LiveTransport,
  type MobileFetchResponse,
  type MobileSavedConnection,
  type MobileTransportCandidate,
  type ProbeResult,
  type ReprobeOutcome,
} from './mobileConnectionTypes';
import {
  directCandidates,
  directCandidatesFromUrl,
  getConnectionStorageKey,
  isSameConnectionUrl,
  parseRelayConfig,
  readConnections,
  readSavedToken,
  relayCandidateOf,
  secureTokenKeyOf,
  upsertMobileConnection,
  migrateLegacyInlineTokens,
  __resetMobileTokenCacheForTests,
} from './mobileConnectionStorage';
import { errorMessage } from '@/lib/errorMessage';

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

const bearerHeaders = (token: string | undefined): HeadersInit | undefined =>
  token ? { Authorization: `Bearer ${token}` } : undefined;

const fetchDirectSession = (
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
type SessionCheck = {
  result: 'valid' | 'needs-login' | 'unreachable';
  /** Set when the server says it asks nobody to sign in. */
  authDisabled?: boolean;
  scope?: unknown;
};

const checkSession = async (response: MobileFetchResponse | null): Promise<SessionCheck> => {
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
const identifyServer = async (url: string, timeoutMs?: number): Promise<ServerIdentity> => {
  const health = await requestWithTimeout(`${url}/health`, { method: 'GET' }, timeoutMs);
  if (!health?.ok) return { reachable: false, status: health?.status ?? null };
  const payload = (await health.json().catch(() => null)) as { serverId?: unknown } | null;
  const serverId = typeof payload?.serverId === 'string' ? payload.serverId.trim() : '';
  return { reachable: true, status: health.status, ...(serverId && { serverId }) };
};

/** Older servers omit serverId from /health: only an explicit mismatch rejects, so old records keep working. */
const isOtherServer = ({ serverId }: ServerIdentity, expected: string | null | undefined): boolean =>
  Boolean(serverId && expected && serverId !== expected);

export const closeTransport = (transport: LiveTransport | null): void => {
  if (transport?.kind === 'relay') transport.tunnel.close();
};

const closeProbeResultTunnel = (result: ProbeResult): void => {
  if (result.status === 'ok') closeTransport(result.transport);
};

export const probeConnectionCandidates = async (
  candidates: MobileTransportCandidate[],
  token: string | undefined,
  options: { fast?: boolean; shouldAbort?: () => boolean; pinnedServerId?: string } = {}
): Promise<ProbeResult> => {
  const { fast, shouldAbort, pinnedServerId } = options;
  const directTimeoutMs = fast ? MOBILE_FAST_PROBE_TIMEOUT_MS : undefined;
  const relay = relayCandidateOf({ candidates });
  const directList = directCandidates({ candidates });

  const probeDirectChain = async (): Promise<ProbeResult> => {
    let wrongServerSeen = false;
    for (const candidate of directList) {
      if (shouldAbort?.()) break;
      const url = getConnectionStorageKey(candidate.url);
      // Credential-free identity check first: the bearer token is only sent
      // to /auth/session after the server's identity (when known) verifies.
      const identity = await identifyServer(url, directTimeoutMs);
      if (shouldAbort?.()) break;
      if (!identity.reachable) continue;
      const wrongPin = isOtherServer(identity, pinnedServerId);
      if (wrongPin || isOtherServer(identity, relay?.serverId)) {
        logConnect('probe:server-id-mismatch', { url });
        wrongServerSeen ||= wrongPin;
        continue;
      }
      const session = await checkSession(await fetchDirectSession(url, token, directTimeoutMs));
      if (shouldAbort?.()) break;
      if (session.result === 'unreachable') continue;
      const needsToken =
        !token && isCapacitorApp() && !session.authDisabled && session.scope !== 'client';
      if (session.result === 'needs-login' || needsToken) return { status: 'needs-login' };
      return { status: 'ok', transport: { kind: 'direct', url, serverId: identity.serverId } };
    }
    return wrongServerSeen
      ? { status: 'unreachable', reason: 'wrong-server' }
      : { status: 'unreachable' };
  };

  const probeRelay = async (): Promise<ProbeResult> => {
    // Never send the old credential after the selection moved on — not even to
    // the old host. A stale probe is wasted radio and a confusing log line.
    if (!relay || shouldAbort?.()) return { status: 'unreachable' };
    const tunnel = createRelayTunnelClient(relay);
    const response = await raceWithTimeout<MobileFetchResponse>(
      fast ? RELAY_FAST_PROBE_TIMEOUT_MS : RELAY_CONNECT_TIMEOUT_MS,
      tunnel.fetch('/auth/session', { headers: bearerHeaders(token) })
    );
    logConnect('relay:session', {
      ok: response?.ok === true,
      status: response?.status ?? null,
      hasToken: Boolean(token),
    });
    const { result } = await checkSession(response);
    if (result === 'valid' && !shouldAbort?.())
      return { status: 'ok', transport: { kind: 'relay', relay, tunnel } };
    tunnel.close();
    return { status: result === 'needs-login' ? 'needs-login' : 'unreachable' };
  };

  if (!relay) return probeDirectChain();
  if (directList.length === 0) return probeRelay();

  // The direct addresses get a head start; after it, or once they all failed,
  // the relay runs too and the first usable answer wins.
  return new Promise<ProbeResult>((resolve) => {
    let settled = false;
    let relayProbe: Promise<ProbeResult> | undefined;
    const finish = (result: ProbeResult): void => {
      settled = true;
      window.clearTimeout(headstartTimer);
      resolve(result);
    };
    const startRelayProbe = (): Promise<ProbeResult> =>
      (relayProbe ??= probeRelay().then((result) => {
        if (settled) closeProbeResultTunnel(result);
        else if (result.status !== 'unreachable') finish(result);
        return result;
      }));
    const headstartTimer = window.setTimeout(() => void startRelayProbe(), RELAY_RACE_HEADSTART_MS);

    void probeDirectChain().then(async (result) => {
      if (result.status === 'unreachable' && !settled) await startRelayProbe();
      if (!settled) finish(result);
    });
  });
};

export const switchToTransport = (
  transport: LiveTransport,
  token: string | null,
  runtimeKey: string
): void => {
  if (transport.kind === 'relay') {
    adoptRelayTunnel(transport.relay, transport.tunnel);
    switchRuntimeEndpoint({
      apiBaseUrl: window.location.origin,
      clientToken: token,
      runtimeKey,
      relay: transport.relay,
    });
  } else {
    switchRuntimeEndpoint({ apiBaseUrl: transport.url, clientToken: token, runtimeKey });
  }
  scheduleCandidateRefresh();
};

/**
 * Trust on first use: the identity a direct address reported before it was
 * trusted. A relay names its server in its own address, so it pins nothing.
 */
export const learnedServerId = (transport: LiveTransport): string | undefined =>
  transport.kind === 'direct' ? transport.serverId : undefined;

/** Saves the connection as last used and moves the app to the transport that answered for it. */
const adoptTransport = (
  connection: MobileSavedConnection,
  transport: LiveTransport,
  token: string | undefined
): void => {
  upsertMobileConnection({
    id: connection.id,
    label: connection.label,
    candidates: connection.candidates,
    pinnedServerId: learnedServerId(transport),
  });
  switchToTransport(transport, token ?? null, secureTokenKeyOf(connection));
};

export const getAutoConnectTargetLabel = (): string | null => readConnections()[0]?.label ?? null;

/** Changes with every endpoint switch, including a disconnect and reconnect to the same server. */
const runtimeSelection = (): string =>
  JSON.stringify([getRuntimeEndpointGeneration(), getRuntimeKey(), getRuntimeApiBaseUrl()]);

export const autoConnectLastInstance = async (): Promise<AutoConnectOutcome> => {
  const selection = runtimeSelection();
  const isStale = (): boolean => runtimeSelection() !== selection;
  await migrateLegacyInlineTokens();
  const candidate = readConnections()[0];
  if (isStale() || !candidate) return { status: 'no-candidate' };
  const { label } = candidate;

  const saved = await readSavedToken(candidate);
  if (saved.status === 'none') return { status: 'no-candidate' };
  if (saved.status === 'failure') return { status: 'unreachable', label };
  // The row says a credential was saved but the secure store has none
  // (backup restore, reinstall, undecryptable entry): re-pair with a
  // notice instead of silently dropping to the connect screen.
  if (saved.status === 'absent') return { status: 'needs-login', label };

  const result = await probeConnectionCandidates(candidate.candidates, saved.token, {
    fast: true,
    pinnedServerId: candidate.pinnedServerId,
  });
  if (isStale()) {
    closeProbeResultTunnel(result);
    return { status: 'no-candidate' };
  }
  if (result.status !== 'ok') return { status: result.status, label };
  adoptTransport(candidate, result.transport, saved.token);
  return { status: 'connected' };
};

export const establishLiveTransport = async (
  candidates: MobileTransportCandidate[],
  pinnedServerId?: string,
): Promise<LiveTransport | null> => {
  const expectedServerId = relayCandidateOf({ candidates })?.serverId;
  for (const candidate of candidates) {
    if (candidate.kind === 'relay') {
      const tunnel = createRelayTunnelClient(candidate.relay);
      const health = await raceWithTimeout(RELAY_CONNECT_TIMEOUT_MS, tunnel.fetch('/health'));
      logConnect('establish:relay:health', {
        ok: health?.ok === true,
        status: health?.status ?? null,
      });
      if (health?.ok) return { kind: 'relay', relay: candidate.relay, tunnel };
      tunnel.close();
      continue;
    }
    const url = getConnectionStorageKey(candidate.url);
    // Checked before any credential is sent over this transport
    // (redemption secret, password login, or stored bearer).
    const identity = await identifyServer(url);
    logConnect('establish:direct:health', { ok: identity.reachable, status: identity.status });
    if (!identity.reachable) continue;
    if (isOtherServer(identity, pinnedServerId) || isOtherServer(identity, expectedServerId)) {
      logConnect('establish:server-id-mismatch', { url });
      continue;
    }
    return { kind: 'direct', url, serverId: identity.serverId };
  }
  return null;
};

export const pairingCandidatesToMobile = (
  candidates: PairingEndpointCandidate[]
): MobileTransportCandidate[] =>
  [...candidates]
    .sort((left, right) => {
      const delta = (left.priority ?? 100) - (right.priority ?? 100);
      if (delta !== 0) return delta;
      const rank = (c: PairingEndpointCandidate): number =>
        c.type === 'relay' ? 2 : c.url.startsWith('https://') ? 0 : 1;
      return rank(left) - rank(right);
    })
    .flatMap((c): MobileTransportCandidate[] => {
      if (c.type !== 'relay') return directCandidatesFromUrl(c.url);
      const relay = parseRelayConfig(c);
      return relay ? [{ kind: 'relay', relay }] : [];
    });

const checkActiveRuntimeSession = async (
  apiBaseUrl: string,
  token: string | undefined
): Promise<SessionCheck['result']> => {
  if (!isRelayModeActive()) {
    const url = getConnectionStorageKey(apiBaseUrl);
    if (!(await identifyServer(url, MOBILE_FAST_PROBE_TIMEOUT_MS)).reachable) return 'unreachable';
    return (await checkSession(await fetchDirectSession(url, token, MOBILE_FAST_PROBE_TIMEOUT_MS))).result;
  }
  // A timed-out or failed check never counts as healthy: a dead tunnel must
  // fall through to candidate failover / recovery, matching the direct path.
  const { result } = await checkSession(
    await raceWithTimeout<MobileFetchResponse>(RELAY_FAST_PROBE_TIMEOUT_MS, runtimeFetch('/auth/session'))
  );
  // Over a relay the request carries whatever bearer the runtime holds, not
  // the captured token, so a refusal here doesn't prove the saved credential
  // is bad. Keep retrying rather than forcing a re-pair.
  return result === 'valid' ? 'valid' : 'unreachable';
};

const isCurrentTransport = (candidate: MobileTransportCandidate): boolean =>
  candidate.kind === 'relay'
    ? isRelayModeActive()
    : !isRelayModeActive() && isSameConnectionUrl(candidate.url, getRuntimeApiBaseUrl());

export const isActiveRuntimeConnection = (connection: MobileSavedConnection): boolean => {
  const runtimeKey = getRuntimeKey();
  return Boolean(runtimeKey) && secureTokenKeyOf(connection) === runtimeKey;
};

const findActiveConnection = (): MobileSavedConnection | null =>
  readConnections().find(isActiveRuntimeConnection) ?? null;

// ---------------------------------------------------------------------------
// Late-probe safety: endpoint selection generation + runtime identity.
//
// `reprobeActiveConnection` captures its selection, then awaits secure reads
// and network probes. An explicit disconnect, a host switch, or a
// disconnect/reconnect flap back to the SAME runtime key while a probe is
// pending must not be undone by that probe's late `upsert`/`switchToTransport`.
// The controller (`MobileConnectionRecovery`) drops late results AFTER the
// switch — too late. The owning core therefore rejects stale selections BEFORE
// every side effect: secure-token use, network sends with old credentials,
// storage upserts, and transport switches.
//
// The saved row's identity and candidates cover storage refreshes that changed
// the row without switching endpoints (a stale upsert must not clobber newer
// candidates). Stale relay winners are closed, never adopted, so
// cancel/dispose cannot leak probe tunnels or close the live winner.
// ---------------------------------------------------------------------------

/** What is selected now, as one comparable value. It names the credential by its storage key and holds no token. */
const activeSelection = (): string => {
  const active = findActiveConnection();
  return JSON.stringify([
    runtimeSelection(),
    active && [active.id, secureTokenKeyOf(active), active.candidates],
  ]);
};

let reprobeInFlight: { selection: string; outcome: Promise<ReprobeOutcome> } | null = null;

const executeReprobe = async (): Promise<ReprobeOutcome> => {
  const outcome = await runReprobeActiveConnection();
  recordMobileDiagnostic('reprobe', { code: outcome });
  return outcome;
};

/**
 * Single-owner core dedup: every caller (recovery controller idle/cycle
 * probes, cold-start classification, online/resume wakes, AND the background
 * candidate-refresh follow-up) shares one in-flight probe per selection: one
 * network race, one switch, no double tunnels. A distinct selection while one
 * is in flight serializes behind it — never parallel — so the older probe can
 * discard (closing its winner) before the fresh selection probes.
 */
export const reprobeActiveConnection = (): Promise<ReprobeOutcome> => {
  const selection = activeSelection();
  if (reprobeInFlight?.selection === selection) return reprobeInFlight.outcome;
  const outcome = (
    reprobeInFlight
      ? reprobeInFlight.outcome.then(executeReprobe, executeReprobe)
      : executeReprobe()
  ).finally(() => {
    if (reprobeInFlight?.outcome === outcome) reprobeInFlight = null;
  });
  reprobeInFlight = { selection, outcome };
  return outcome;
};

const runReprobeActiveConnection = async (): Promise<ReprobeOutcome> => {
  const active = findActiveConnection();
  if (!active) return 'no-connection';
  const selection = activeSelection();
  const apiBaseUrl = getRuntimeApiBaseUrl();
  const isStale = (): boolean => activeSelection() !== selection;

  const saved = await readSavedToken(active);
  // Secure read resolved after a disconnect/switch: never use the old
  // credential and never commit — the selection is gone.
  if (isStale()) return 'no-connection';
  // Read failure/timeout is temporary: let the recovery controller retry. An
  // authoritatively absent token on a row that saved one can never recover by
  // retrying — enter the re-pair flow.
  if (saved.status === 'failure') return 'unreachable';
  if (saved.status === 'absent') return 'needs-login';
  // A connection saved without a token (a server with no UI password, or a
  // password login that rides on its session cookie) is probed without one,
  // as the server list connects it. Returning 'unreachable' here left the
  // recovery cycle and its Retry button probing nothing, forever.
  const token = saved.status === 'present' ? saved.token : undefined;

  const moveToFirstOf = async (candidates: MobileTransportCandidate[]): Promise<ReprobeOutcome> => {
    const result = await probeConnectionCandidates(candidates, token, {
      fast: true,
      shouldAbort: isStale,
      pinnedServerId: active.pinnedServerId,
    });
    if (isStale()) {
      closeProbeResultTunnel(result);
      return 'no-connection';
    }
    if (result.status !== 'ok') return result.status;
    adoptTransport(active, result.transport, token);
    return 'switched';
  };

  const currentIndex = active.candidates.findIndex(isCurrentTransport);
  if (currentIndex < 0) return moveToFirstOf(active.candidates);

  const better = await moveToFirstOf(active.candidates.slice(0, currentIndex));
  if (better === 'switched' || better === 'no-connection') return better;

  // A preferred address that wants a login doesn't mean the current one does:
  // a password login's session cookie belongs to the address it was made on.
  // Check the current session first, and only go to login if it can't be used.
  //
  // Validate against the CAPTURED base URL with the captured token, never
  // the current URL: after a host switch the current URL is a different host
  // and the old credential must not be sent there.
  const check = await checkActiveRuntimeSession(apiBaseUrl, token);
  if (isStale()) return 'no-connection';
  if (check === 'valid') {
    // A cold launch restores the persisted endpoint but not the bearer,
    // which lives only in memory. `restoreColdLaunchCredential` normally
    // applies it before the first bootstrap; if that secure read failed,
    // the probe above just proved the saved token works here, so apply it
    // now; without it every runtime request 401s unless a session cookie
    // happens to cover for it (password logins).
    const isDirect = active.candidates[currentIndex]?.kind === 'direct';
    if (token && isDirect && getRuntimeBearerTokenSync() !== token.trim()) {
      switchToTransport({ kind: 'direct', url: apiBaseUrl }, token, secureTokenKeyOf(active));
      return 'switched';
    }
    scheduleCandidateRefresh();
    return 'unchanged';
  }
  // The server answered and refused the credential: a rejected saved token,
  // an expired password session, or a server that now needs a login. As in
  // the candidate probe, that goes to login; retrying can't fix it.
  if (check === 'needs-login' || better === 'needs-login') return 'needs-login';
  return moveToFirstOf(active.candidates.slice(currentIndex + 1));
};

let candidateRefreshInFlight = false;

/** The addresses a server says it can be reached at, best first: LAN and public ones, then Tailscale's. */
const readReportedUrls = (reported: unknown): string[] => {
  const urls: { lan: string[]; tailscale: string[] } = { lan: [], tailscale: [] };
  for (const entry of Array.isArray(reported) ? reported : []) {
    const { type, url } = (entry ?? {}) as { type?: unknown; url?: unknown };
    // Tailscale candidates are direct https URLs like LAN ones, but they
    // survive DHCP churn and NAT — learn them alongside LAN addresses.
    // `tunnel` is a configured https public URL (a reverse-proxy host);
    // the server lists it first, so it leads the learned direct URLs.
    if ((type !== 'lan' && type !== 'tunnel' && type !== 'tailscale') || typeof url !== 'string') continue;
    urls[type === 'tailscale' ? 'tailscale' : 'lan'].push(
      ...directCandidates({ candidates: directCandidatesFromUrl(url) }).map((candidate) => candidate.url)
    );
  }
  return [...urls.lan, ...urls.tailscale];
};

const refreshActiveConnectionCandidates = async (): Promise<CandidateRefreshResult> => {
  const skip = (reason: string, detail?: { status: number | null }): CandidateRefreshResult => {
    logConnect('candidates:refresh-skip', { reason, ...detail });
    return 'skipped';
  };
  if (candidateRefreshInFlight) return 'skipped';
  const active = findActiveConnection();
  if (!active) return skip('no-active-connection');
  const relay = relayCandidateOf(active);
  if (!relay) return skip('no-relay-candidate');
  // Capture the selection before the network fetch: an explicit disconnect
  // or host switch while the fetch is pending must not upsert stale LAN
  // candidates into the (possibly deleted) old row.
  const selection = activeSelection();
  candidateRefreshInFlight = true;
  try {
    const response = await raceWithTimeout(
      RELAY_CONNECT_TIMEOUT_MS,
      runtimeFetch('/api/client-auth/connection/candidates')
    );
    if (!response?.ok) return skip('fetch-failed', { status: response?.status ?? null });
    const payload = (await response.json().catch(() => null)) as {
      serverId?: unknown;
      candidates?: unknown;
    } | null;
    if (activeSelection() !== selection) return skip('selection-changed');
    if (payload?.serverId !== relay.serverId) return skip('server-id-mismatch');
    const reported = readReportedUrls(payload.candidates);
    if (reported.length === 0) return skip('no-lan-reported');
    const savedHttps = directCandidates(active)
      .map((candidate) => candidate.url)
      .filter((url) => url.startsWith('https://'));
    const next: MobileTransportCandidate[] = [
      ...[...new Set([...reported, ...savedHttps])].map((url) => ({ kind: 'direct' as const, url })),
      { kind: 'relay', relay },
    ];
    if (JSON.stringify(active.candidates) === JSON.stringify(next)) return 'unchanged';
    logConnect('candidates:refreshed', { directCount: next.length - 1 });
    upsertMobileConnection({ id: active.id, label: active.label, candidates: next });
    return 'updated';
  } finally {
    candidateRefreshInFlight = false;
  }
};

const scheduleCandidateRefresh = (): void => {
  window.setTimeout(() => {
    void (async () => {
      const result = await refreshActiveConnectionCandidates().catch(
        (): CandidateRefreshResult => 'skipped'
      );
      logConnect('candidates:refresh-result', { result });
      // Background follow-up shares the core single-owner reprobe: if a
      // controller probe is already in flight for the same selection it
      // collapses into it instead of double-switching transports.
      if (result === 'updated' && isRelayModeActive()) {
        await reprobeActiveConnection().catch(() => null);
      }
    })();
  }, CANDIDATE_REFRESH_DELAY_MS);
};

let coldLaunchCredential: Promise<void> | null = null;

/**
 * Cold launch: put the saved client token back before anything bootstraps.
 * `runtime-switch` persists the last endpoint and runtime key but never the
 * token, so without this the first bootstrap, settings sync, and event stream
 * go out unauthenticated. A password-login device hides that behind its
 * session cookie; a QR-paired device has only the token. Runs once per app
 * launch and never throws: failures leave the runtime as it was, and the
 * cold-launch reprobe classifies them (and applies the token itself if the
 * secure read succeeds later).
 */
export const restoreColdLaunchCredential = (): Promise<void> => {
  coldLaunchCredential ??= (async () => {
    if (!getRuntimeApiBaseUrl() || getRuntimeBearerTokenSync()) return;
    const active = findActiveConnection();
    if (!active) return;
    const selection = activeSelection();
    const saved = await readSavedToken(active);
    // An explicit switch or disconnect while the read was pending already
    // carries its own credential; never overwrite it with this one.
    if (saved.status !== 'present' || activeSelection() !== selection || getRuntimeBearerTokenSync()) return;
    setRuntimeBearerToken(saved.token);
    logConnect('cold-launch:credential-restored');
  })().catch((error: unknown) => {
    console.warn('[mobile-connect] cold-launch credential restore failed', error);
  });
  return coldLaunchCredential;
};

/** Test-only reset for the core single-flight state (per-file isolation). */
export const __resetMobileProbeStateForTests = (): void => {
  reprobeInFlight = null;
  candidateRefreshInFlight = false;
  coldLaunchCredential = null;
  __resetMobileTokenCacheForTests();
};
