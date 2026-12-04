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
  type AutoConnectOutcome,
  type CandidateRefreshResult,
  type ChosenTransport,
  type LiveTransport,
  type MobileFetchResponse,
  type MobileRelayConfig,
  type MobileSavedConnection,
  type MobileSessionStatus,
  type MobileTransportCandidate,
  type ProbeResult,
  type RelayProbeOutcome,
  type RelayProbeResult,
  type ReprobeOutcome,
} from './mobileConnectionTypes';
import {
  directCandidates,
  directCandidatesFromUrl,
  isSameConnectionUrl,
  normalizeConnectionUrl,
  parseRelayConfig,
  readConnections,
  readSecureToken,
  relayCandidateOf,
  relayConnectionRuntimeKey,
  secureTokenKeyOf,
  serializeCandidate,
  upsertMobileConnection,
  migrateLegacyInlineTokens,
  __resetMobileTokenCacheForTests,
} from './mobileConnectionStorage';

export const logDetail = (detail: Record<string, unknown>): string => {
  try {
    return JSON.stringify(detail);
  } catch {
    return String(detail);
  }
};

export const logConnect = (
  step: string,
  detail: Record<string, unknown> = {}
): void => {
  console.info('[mobile-connect]', step, logDetail(detail));
  recordMobileDiagnostic('connect', {
    code: step,
    status: typeof detail.status === 'number' ? detail.status : undefined,
    detail:
      typeof detail.reason === 'string'
        ? detail.reason
        : typeof detail.result === 'string'
          ? detail.result
          : undefined,
  });
};

export const logStorage = (
  step: string,
  detail: Record<string, unknown> = {}
): void => {
  console.info('[mobile-storage]', step, logDetail(detail));
};

export const parseMaybeJson = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
};

export const getJsonRequestData = (
  body: BodyInit | null | undefined
): unknown => {
  if (typeof body !== 'string') return body ?? undefined;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return body;
  }
};

export const nativeHttpRequest = async (
  url: string,
  init?: RequestInit,
  options?: { timeoutMs?: number }
): Promise<MobileFetchResponse | null> => {
  if (!isCapacitorApp()) return null;
  const timeoutMs = options?.timeoutMs ?? MOBILE_CONNECT_TIMEOUT_MS;
  try {
    const { CapacitorHttp } = await import('@capacitor/core');
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const response = await CapacitorHttp.request({
      url,
      method: init?.method || 'GET',
      headers,
      data: getJsonRequestData(init?.body),
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
    });
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      source: 'native-http',
      json: async () => parseMaybeJson(response.data),
    };
  } catch (error) {
    console.warn(
      '[mobile-connect]',
      'native-http failed',
      logDetail({
        url,
        error: error instanceof Error ? error.message : String(error),
      })
    );
    return null;
  }
};

export const browserFetchRequest = async (
  url: string,
  init?: RequestInit
): Promise<MobileFetchResponse | null> => {
  const response = await fetch(url, init).catch((error) => {
    console.warn(
      '[mobile-connect]',
      'browser-fetch failed',
      logDetail({
        url,
        error: error instanceof Error ? error.message : String(error),
      })
    );
    return null;
  });
  if (!response) return null;
  return {
    ok: response.ok,
    status: response.status,
    source: 'browser-fetch',
    json: () => response.json(),
  };
};

export const raceWithTimeout = async <T,>(
  timeoutMs: number,
  operation: Promise<T | null>,
  onTimeout?: () => void
): Promise<T | null> => {
  let timeoutId: number | undefined;
  const timeout = new Promise<null>((resolve) => {
    timeoutId = window.setTimeout(() => {
      onTimeout?.();
      resolve(null);
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation, timeout]);
  } catch {
    return null;
  } finally {
    if (timeoutId !== undefined) window.clearTimeout(timeoutId);
  }
};

export const requestWithTimeout = async (
  url: string,
  init?: RequestInit,
  options?: { totalTimeoutMs?: number }
): Promise<MobileFetchResponse | null> => {
  const total = options?.totalTimeoutMs ?? MOBILE_CONNECT_TIMEOUT_MS;
  const startedAt = Date.now();
  const nativeTimeoutMs = Math.min(MOBILE_NATIVE_HTTP_TIMEOUT_MS, total);
  const native = await raceWithTimeout(
    nativeTimeoutMs,
    nativeHttpRequest(url, init, { timeoutMs: nativeTimeoutMs })
  );
  if (native) return native;

  const controller = new AbortController();
  const remainingMs = Math.max(500, total - (Date.now() - startedAt));
  return raceWithTimeout(
    remainingMs,
    browserFetchRequest(url, { ...init, signal: controller.signal }),
    () => controller.abort()
  );
};

export const readSessionStatus = async (
  response: { json: () => Promise<unknown> } | null
): Promise<MobileSessionStatus | null> => {
  if (!response) return null;
  const payload = await response.json().catch(() => null);
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  return {
    authenticated:
      typeof record.authenticated === 'boolean' ? record.authenticated : undefined,
    disabled:
      typeof record.disabled === 'boolean' ? record.disabled : undefined,
    scope: typeof record.scope === 'string' ? record.scope : undefined,
  };
};

export const probeRelaySession = async (
  relay: MobileRelayConfig,
  token?: string,
  grant?: string,
  timeoutMs: number = RELAY_CONNECT_TIMEOUT_MS,
  options?: { keepTunnel?: boolean; shouldAbort?: () => boolean }
): Promise<RelayProbeResult> => {
  // Never send the old credential after the selection moved on — not even to
  // the old host. A stale probe is wasted radio and a confusing log line.
  if (options?.shouldAbort?.()) return { outcome: 'unreachable' };
  const tunnel = createRelayTunnelClient({
    relayUrl: relay.relayUrl,
    serverId: relay.serverId,
    hostEncPubJwk: relay.hostEncPubJwk,
    ...(grant ? { grant } : {}),
  });
  const finish = (outcome: RelayProbeOutcome): RelayProbeResult => {
    if (outcome === 'ok' && options?.keepTunnel) return { outcome, tunnel };
    tunnel.close();
    return { outcome };
  };
  try {
    const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
    const session = await raceWithTimeout(
      timeoutMs,
      tunnel.fetch('/auth/session', { headers }).catch(() => null)
    );
    logConnect('relay:session', {
      ok: session?.ok === true,
      status: session?.status ?? null,
      hasToken: Boolean(token),
    });
    if (!session) return finish('unreachable');
    if (session.status === 401)
      return finish(token ? 'auth-failed' : 'needs-login');
    if (!session.ok && session.status !== 404) return finish('auth-failed');
    const status = await readSessionStatus(session);
    if (status && status.disabled !== true && status.authenticated === false) {
      return finish(token ? 'auth-failed' : 'needs-login');
    }
    return finish('ok');
  } catch (error) {
    tunnel.close();
    throw error;
  }
};

export const switchToRelayRuntime = (
  relay: MobileRelayConfig,
  clientToken: string | null,
  grant?: string,
  runtimeKey?: string,
  liveTunnel?: ReturnType<typeof createRelayTunnelClient>
): void => {
  const apiBaseUrl =
    typeof window !== 'undefined' ? window.location.origin : '';
  const descriptor = {
    relayUrl: relay.relayUrl,
    serverId: relay.serverId,
    hostEncPubJwk: relay.hostEncPubJwk,
    ...(grant ? { grant } : {}),
  };
  if (liveTunnel) {
    adoptRelayTunnel(descriptor, liveTunnel);
  }
  switchRuntimeEndpoint({
    apiBaseUrl,
    clientToken,
    runtimeKey: runtimeKey ?? relayConnectionRuntimeKey(relay),
    relay: descriptor,
  });
};

const readHealthServerId = async (
  health: MobileFetchResponse | null,
): Promise<string | null> => {
  if (!health?.ok) return null;
  const payload = await health.json().catch(() => null);
  const reported =
    payload && typeof payload === 'object'
      ? (payload as Record<string, unknown>).serverId
      : null;
  return typeof reported === 'string' && reported.trim() ? reported.trim() : null;
};

export const probeConnectionCandidates = async (
  candidates: MobileTransportCandidate[],
  token: string | undefined,
  options?: { fast?: boolean; shouldAbort?: () => boolean; pinnedServerId?: string | null }
): Promise<ProbeResult> => {
  const shouldAbort = options?.shouldAbort;
  const requestOptions = options?.fast
    ? { totalTimeoutMs: MOBILE_FAST_PROBE_TIMEOUT_MS }
    : undefined;
  const expectedServerId = relayCandidateOf({ candidates })?.serverId ?? null;
  const relayCandidate =
    candidates.find(
      (c): c is Extract<MobileTransportCandidate, { kind: 'relay' }> =>
        c.kind === 'relay'
    ) ?? null;
  const directList = candidates.filter(
    (c): c is Extract<MobileTransportCandidate, { kind: 'direct' }> =>
      c.kind === 'direct'
  );

  const pin = typeof options?.pinnedServerId === 'string' && options.pinnedServerId.trim()
    ? options.pinnedServerId.trim()
    : null;

  const probeDirectChain = async (): Promise<ProbeResult> => {
    let wrongServerSeen = false;
    let learnedServerId: string | null = null;
    for (const candidate of directList) {
      if (shouldAbort?.()) return { status: 'unreachable' };
      const url = normalizeConnectionUrl(candidate.url) || candidate.url;
      // Credential-free identity check first: the bearer token is only sent
      // to /auth/session after the pin (when present) verifies.
      const health = await requestWithTimeout(
        `${url}/health`,
        { method: 'GET' },
        requestOptions
      );
      if (shouldAbort?.()) return { status: 'unreachable' };
      if (!health?.ok) continue;
      const reportedServerId = await readHealthServerId(health);
      if (pin) {
        // Older servers omit serverId from /health: only an explicit
        // mismatch rejects, so old records keep working.
        if (reportedServerId && reportedServerId !== pin) {
          logConnect('probe:server-id-mismatch', { url });
          wrongServerSeen = true;
          continue;
        }
      } else if (reportedServerId && !learnedServerId) {
        // Trust on first use: learn the pin for the next probe.
        learnedServerId = reportedServerId;
      }
      if (expectedServerId) {
        if (reportedServerId && reportedServerId !== expectedServerId) {
          logConnect('probe:server-id-mismatch', { url });
          continue;
        }
      }
      const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
      const session = await requestWithTimeout(
        `${url}/auth/session`,
        {
          method: 'GET',
          credentials: token ? 'omit' : 'include',
          headers,
        },
        requestOptions
      );
      if (shouldAbort?.()) return { status: 'unreachable' };
      if (session?.status === 401) return { status: 'needs-login' };
      if (!session || (!session.ok && session.status !== 404)) continue;
      const status = await readSessionStatus(session);
      if (status && status.disabled !== true && status.authenticated === false)
        return { status: 'needs-login' };
      const authDisabled = status?.disabled === true;
      if (
        !token &&
        isCapacitorApp() &&
        !authDisabled &&
        status?.scope !== 'client'
      )
        return { status: 'needs-login' };
      return {
        status: 'ok',
        transport: {
          kind: 'direct',
          url,
          ...(reportedServerId ? { serverId: reportedServerId } : {}),
        },
        ...(learnedServerId ? { serverId: learnedServerId } : {}),
      };
    }
    return wrongServerSeen
      ? { status: 'unreachable', reason: 'wrong-server' }
      : { status: 'unreachable' };
  };

  const probeRelay = async (): Promise<ProbeResult> => {
    if (!relayCandidate) return { status: 'unreachable' };
    if (shouldAbort?.()) return { status: 'unreachable' };
    const { outcome, tunnel } = await probeRelaySession(
      relayCandidate.relay,
      token,
      undefined,
      options?.fast ? RELAY_FAST_PROBE_TIMEOUT_MS : undefined,
      { keepTunnel: true, ...(shouldAbort ? { shouldAbort } : {}) }
    );
    if (shouldAbort?.()) {
      tunnel?.close();
      return { status: 'unreachable' };
    }
    if (outcome === 'ok')
      return {
        status: 'ok',
        transport: { kind: 'relay', relay: relayCandidate.relay, tunnel },
      };
    if (outcome === 'needs-login' || outcome === 'auth-failed')
      return { status: 'needs-login' };
    return { status: 'unreachable' };
  };

  if (!relayCandidate) return probeDirectChain();
  if (directList.length === 0) return probeRelay();

  return new Promise<ProbeResult>((resolve) => {
    let settled = false;
    let relayCancelled = false;
    let headstartTimer: number | undefined;
    let directResult: ProbeResult | null = null;
    let relayResult: ProbeResult | null = null;

    const closeUnusedRelayTunnel = (result: ProbeResult | null) => {
      if (result?.status === 'ok' && result.transport.kind === 'relay')
        result.transport.tunnel?.close();
    };
    const finish = (result: ProbeResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const startRelayProbe = () => {
      if (relayCancelled || settled) return;
      if (shouldAbort?.()) return;
      if (headstartTimer !== undefined) {
        window.clearTimeout(headstartTimer);
        headstartTimer = undefined;
      }
      void probeRelay().then((result) => {
        relayResult = result;
        if (settled || relayCancelled) {
          closeUnusedRelayTunnel(result);
          return;
        }
        if (result.status === 'ok' || result.status === 'needs-login') {
          finish(result);
          return;
        }
        if (directResult) finish(directResult);
      });
    };

    void probeDirectChain().then((result) => {
      directResult = result;
      if (settled) return;
      if (result.status === 'ok' || result.status === 'needs-login') {
        relayCancelled = true;
        if (headstartTimer !== undefined) window.clearTimeout(headstartTimer);
        closeUnusedRelayTunnel(relayResult);
        finish(result);
        return;
      }
      if (relayResult) {
        finish(relayResult);
        return;
      }
      startRelayProbe();
    });

    headstartTimer = window.setTimeout(startRelayProbe, RELAY_RACE_HEADSTART_MS);
  });
};

export const switchToTransport = (
  transport: ChosenTransport,
  token: string | null,
  options?: { runtimeKey?: string; grant?: string }
): void => {
  if (transport.kind === 'relay') {
    switchToRelayRuntime(
      transport.relay,
      token,
      options?.grant,
      options?.runtimeKey,
      transport.tunnel
    );
  } else {
    switchRuntimeEndpoint({
      apiBaseUrl: transport.url,
      clientToken: token,
      runtimeKey: options?.runtimeKey,
    });
  }
  scheduleCandidateRefresh();
};

export const getAutoConnectTargetLabel = (): string | null => {
  const candidate = readConnections()[0];
  return candidate?.label?.trim() ? candidate.label : null;
};

export const autoConnectLastInstance = async (): Promise<AutoConnectOutcome> => {
  const generationBefore = getRuntimeEndpointGeneration();
  const runtimeBefore = `${getRuntimeKey()}|${getRuntimeApiBaseUrl()}`;
  const isStale = (): boolean =>
    getRuntimeEndpointGeneration() !== generationBefore ||
    `${getRuntimeKey()}|${getRuntimeApiBaseUrl()}` !== runtimeBefore;
  await migrateLegacyInlineTokens();
  if (isStale()) return { status: 'no-candidate' };
  const candidate = readConnections()[0];
  if (!candidate) return { status: 'no-candidate' };

  let token: string | undefined;
  if (isCapacitorApp()) {
    if (!candidate.hasToken) {
      return { status: 'no-candidate' };
    }
    const readResult = await readSecureToken(secureTokenKeyOf(candidate));
    if (readResult.status === 'failure') {
      return { status: 'unreachable', label: candidate.label };
    }
    if (readResult.status === 'absent' || !readResult.token) {
      // The row says a credential was saved but the secure store has none
      // (backup restore, reinstall, undecryptable entry): re-pair with a
      // notice instead of silently dropping to the connect screen.
      return { status: 'needs-login', label: candidate.label };
    }
    token = readResult.token;
  } else {
    token = candidate.clientToken;
    if (!token) return { status: 'no-candidate' };
  }

  const result = await probeConnectionCandidates(candidate.candidates, token, {
    fast: true,
    pinnedServerId: candidate.pinnedServerId,
  });
  if (isStale()) {
    closeProbeResultTunnel(result);
    return { status: 'no-candidate' };
  }
  if (result.status === 'needs-login')
    return { status: 'needs-login', label: candidate.label };
  if (result.status !== 'ok')
    return { status: 'unreachable', label: candidate.label };
  await upsertMobileConnection({
    id: candidate.id,
    label: candidate.label,
    candidates: candidate.candidates,
    // Trust on first use: pin the verified identity when unknown.
    ...(!candidate.pinnedServerId && result.serverId ? { pinnedServerId: result.serverId } : {}),
  });
  if (isStale()) {
    closeChosenTransportTunnel(result.transport);
    return { status: 'no-candidate' };
  }
  switchToTransport(result.transport, token, {
    runtimeKey: secureTokenKeyOf(candidate),
  });
  return { status: 'connected' };
};

/**
 * Outcome of a session check. 'auth-rejected' means the server answered and
 * refused the credential (401, or `authenticated: false` with auth enabled);
 * 'unreachable' covers no answer, a timeout, or any other failure.
 */
type SessionCheck = 'valid' | 'auth-rejected' | 'unreachable';

const sessionCheckOf = async (
  session: { ok: boolean; status: number; json: () => Promise<unknown> } | null
): Promise<SessionCheck> => {
  if (!session) return 'unreachable';
  if (session.status === 401) return 'auth-rejected';
  if (!session.ok && session.status !== 404) return 'unreachable';
  const status = await readSessionStatus(session);
  return status && status.disabled !== true && status.authenticated === false
    ? 'auth-rejected'
    : 'valid';
};

const checkMobileConnectionSession = async (
  input: {
    url: string;
    clientToken?: string | null;
  },
  options?: { fast?: boolean }
): Promise<SessionCheck> => {
  let url = '';
  try {
    url = normalizeConnectionUrl(input.url);
  } catch {
    return 'unreachable';
  }
  if (!url) return 'unreachable';

  const token = input.clientToken?.trim() || undefined;
  const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
  const requestOptions = options?.fast
    ? { totalTimeoutMs: MOBILE_FAST_PROBE_TIMEOUT_MS }
    : undefined;

  const health = await requestWithTimeout(
    `${url}/health`,
    { method: 'GET', headers },
    requestOptions
  );
  if (!health?.ok) return 'unreachable';

  const session = await requestWithTimeout(
    `${url}/auth/session`,
    {
      method: 'GET',
      credentials: token ? 'omit' : 'include',
      headers,
    },
    requestOptions
  );
  return sessionCheckOf(session);
};

export const validateMobileConnectionSession = async (
  input: {
    url: string;
    clientToken?: string | null;
  },
  options?: { fast?: boolean }
): Promise<boolean> =>
  (await checkMobileConnectionSession(input, options)) === 'valid';

export const establishLiveTransport = async (
  candidates: MobileTransportCandidate[],
  pinnedServerId?: string | null,
): Promise<LiveTransport | null> => {
  const expectedServerId = relayCandidateOf({ candidates })?.serverId ?? null;
  const pin = typeof pinnedServerId === 'string' && pinnedServerId.trim()
    ? pinnedServerId.trim()
    : null;
  for (const candidate of candidates) {
    if (candidate.kind === 'relay') {
      const tunnel = createRelayTunnelClient(candidate.relay);
      const health = await raceWithTimeout(
        RELAY_CONNECT_TIMEOUT_MS,
        tunnel.fetch('/health').catch(() => null)
      );
      logConnect('establish:relay:health', {
        ok: health?.ok === true,
        status: health?.status ?? null,
      });
      if (health?.ok)
        return { kind: 'relay', relay: candidate.relay, tunnel };
      tunnel.close();
      continue;
    }
    const url = normalizeConnectionUrl(candidate.url) || candidate.url;
    const health = await requestWithTimeout(`${url}/health`, { method: 'GET' });
    logConnect('establish:direct:health', {
      ok: health?.ok === true,
      status: health?.status ?? null,
    });
    if (!health?.ok) continue;
    // Credential-free pin check before any credential is sent over this
    // transport (redemption secret, password login, or stored bearer).
    const reportedServerId = await readHealthServerId(health);
    if (pin) {
      if (reportedServerId && reportedServerId !== pin) {
        logConnect('establish:server-id-mismatch', { url });
        continue;
      }
    }
    if (expectedServerId) {
      if (reportedServerId && reportedServerId !== expectedServerId) {
        logConnect('establish:server-id-mismatch', { url });
        continue;
      }
    }
    return {
      kind: 'direct',
      url,
      ...(reportedServerId ? { serverId: reportedServerId } : {}),
    };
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
      if (c.type === 'relay') {
        const relay = parseRelayConfig({
          relayUrl: c.relayUrl,
          serverId: c.serverId,
          hostEncPubJwk: c.hostEncPubJwk,
        });
        return relay ? [{ kind: 'relay', relay }] : [];
      }
      return directCandidatesFromUrl(c.url);
    });

const checkActiveRuntimeSession = async (
  input: {
    url: string;
    clientToken?: string | null;
  },
  options?: { fast?: boolean }
): Promise<SessionCheck> => {
  if (!isRelayModeActive())
    return checkMobileConnectionSession(input, options);
  const session = await raceWithTimeout(
    options?.fast ? RELAY_FAST_PROBE_TIMEOUT_MS : RELAY_CONNECT_TIMEOUT_MS,
    runtimeFetch('/auth/session')
      .then((response): Response | null => response)
      .catch(() => null)
  );
  // A timed-out or failed check never counts as healthy: a dead tunnel must
  // fall through to candidate failover / recovery, matching the direct path.
  const check = await sessionCheckOf(session);
  // Over a relay the request carries whatever bearer the runtime holds, not
  // the captured token, so a refusal here doesn't prove the saved credential
  // is bad. Keep retrying rather than forcing a re-pair.
  return check === 'auth-rejected' ? 'unreachable' : check;
};

export const validateActiveRuntimeSession = async (
  input: {
    url: string;
    clientToken?: string | null;
  },
  options?: { fast?: boolean }
): Promise<boolean> =>
  (await checkActiveRuntimeSession(input, options)) === 'valid';

export const transportMatchesCurrentRuntime = (
  transport: ChosenTransport
): boolean =>
  transport.kind === 'relay'
    ? isRelayModeActive()
    : !isRelayModeActive() &&
      isSameConnectionUrl(transport.url, getRuntimeApiBaseUrl());

export const findActiveConnection = (): MobileSavedConnection | null => {
  const runtimeKey = getRuntimeKey();
  if (!runtimeKey) return null;
  return (
    readConnections().find(
      (connection) => secureTokenKeyOf(connection) === runtimeKey
    ) ?? null
  );
};

export const isActiveRuntimeConnection = (
  connection: MobileSavedConnection
): boolean => {
  const runtimeKey = getRuntimeKey();
  return Boolean(runtimeKey) && secureTokenKeyOf(connection) === runtimeKey;
};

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
// `getRuntimeEndpointGeneration()` bumps on every `switchRuntimeEndpoint`
// (including explicit disconnects), so a same-key reconnect still invalidates
// the older probe. Runtime identity (`getRuntimeKey()` + `getRuntimeApiBaseUrl()`)
// covers host switches even if the generation were missed, and the saved-row
// identity + candidate snapshot covers storage refreshes that changed the row
// without switching endpoints (a stale upsert must not clobber newer candidates).
// Stale relay winners are closed, never adopted, so cancel/dispose cannot leak
// probe tunnels or close the live winner.
// ---------------------------------------------------------------------------

type ReprobeSelection = {
  generation: number;
  runtimeKey: string;
  apiBaseUrl: string;
  connectionId: string;
  secureKey: string;
  candidatesJson: string;
};

const captureReprobeSelection = (
  active: MobileSavedConnection
): ReprobeSelection => ({
  generation: getRuntimeEndpointGeneration(),
  runtimeKey: getRuntimeKey(),
  apiBaseUrl: getRuntimeApiBaseUrl(),
  connectionId: active.id,
  secureKey: secureTokenKeyOf(active),
  candidatesJson: JSON.stringify(active.candidates.map(serializeCandidate)),
});

const isReprobeSelectionStale = (selection: ReprobeSelection): boolean => {
  if (getRuntimeEndpointGeneration() !== selection.generation) return true;
  if (getRuntimeKey() !== selection.runtimeKey) return true;
  if (getRuntimeApiBaseUrl() !== selection.apiBaseUrl) return true;
  const current = findActiveConnection();
  if (!current || current.id !== selection.connectionId) return true;
  if (secureTokenKeyOf(current) !== selection.secureKey) return true;
  try {
    if (
      JSON.stringify(current.candidates.map(serializeCandidate)) !==
      selection.candidatesJson
    )
      return true;
  } catch {
    return true;
  }
  return false;
};

const closeChosenTransportTunnel = (
  transport: ChosenTransport | undefined
): void => {
  try {
    if (transport?.kind === 'relay') transport.tunnel?.close();
  } catch {
    // Best-effort cleanup — a stale probe must never throw while discarding.
  }
};

const closeProbeResultTunnel = (result: ProbeResult): void => {
  if (result.status === 'ok') closeChosenTransportTunnel(result.transport);
};

const reprobeSelectionKeyOf = (selection: ReprobeSelection | null): string =>
  selection
    ? // Identity mirrors `isReprobeSelectionStale`: generation, runtime
      // identity, saved-row identity, credential reference, and candidate
      // snapshot. `secureKey` is a storage reference (URL / relay key), not a
      // secret value, and `candidatesJson` holds URLs plus the relay public
      // config — neither carries tokens — so both are safe to fold into the
      // single-flight key. Excluding them let a candidate-refresh follow-up
      // share the old stale promise and never probe fresh.
      `${selection.generation}|${selection.runtimeKey}|${selection.apiBaseUrl}|${selection.connectionId}|${selection.secureKey}|${selection.candidatesJson}`
    : `noselection|${getRuntimeEndpointGeneration()}|${getRuntimeKey()}`;

let reprobeInFlight: Promise<ReprobeOutcome> | null = null;
let reprobeInFlightKey = '';

const trackReprobeFlight = (
  key: string,
  promise: Promise<ReprobeOutcome>
): Promise<ReprobeOutcome> => {
  const tracked = promise.finally(() => {
    if (reprobeInFlight === tracked) {
      reprobeInFlight = null;
      reprobeInFlightKey = '';
    }
  });
  reprobeInFlight = tracked;
  reprobeInFlightKey = key;
  return tracked;
};

const executeReprobeActiveConnection = async (): Promise<ReprobeOutcome> => {
  const outcome = await runReprobeActiveConnection();
  recordMobileDiagnostic('reprobe', { code: outcome });
  return outcome;
};

export const reprobeActiveConnection = (): Promise<ReprobeOutcome> => {
  // Single-owner core dedup: every caller (recovery controller idle/cycle
  // probes, cold-start classification, online/resume wakes, AND the background
  // candidate-refresh follow-up) shares one in-flight probe per selection.
  // Same-selection concurrent calls share the promise (one network race, one
  // switch, no double tunnels). A distinct selection while one is in flight
  // serializes behind it — never parallel — so the older probe can discard
  // (closing its winner) before the fresh selection probes.
  const snapshot = findActiveConnection();
  const snapshotSelection = snapshot ? captureReprobeSelection(snapshot) : null;
  const snapshotKey = reprobeSelectionKeyOf(snapshotSelection);
  if (reprobeInFlight && reprobeInFlightKey === snapshotKey)
    return reprobeInFlight;
  if (reprobeInFlight) {
    const previous = reprobeInFlight;
    const chained = previous.then(
      () => executeReprobeActiveConnection(),
      () => executeReprobeActiveConnection()
    );
    return trackReprobeFlight(snapshotKey, chained);
  }
  return trackReprobeFlight(snapshotKey, executeReprobeActiveConnection());
};

const runReprobeActiveConnection = async (): Promise<ReprobeOutcome> => {
  const active = findActiveConnection();
  if (!active) return 'no-connection';
  const selection = captureReprobeSelection(active);
  const isStale = (): boolean => isReprobeSelectionStale(selection);

  let token: string | undefined;
  if (isCapacitorApp()) {
    if (active.hasToken) {
      const readResult = await readSecureToken(secureTokenKeyOf(active));
      if (readResult.status === 'present') {
        token = readResult.token;
      } else {
        if (isStale()) return 'no-connection';
        // Read failure/timeout is temporary: let the recovery controller
        // retry. An authoritatively absent token while active.hasToken is
        // true can never recover by retrying — enter the re-pair flow.
        return readResult.status === 'absent' ? 'needs-login' : 'unreachable';
      }
    }
    // Secure read resolved after a disconnect/switch: never use the old
    // credential and never commit — the selection is gone.
    if (isStale()) return 'no-connection';
  } else {
    token = active.clientToken || undefined;
  }
  // A connection saved without a token (a server with no UI password, or a
  // password login that rides on its session cookie) is probed without one,
  // as the server list connects it. Returning 'unreachable' here left the
  // recovery cycle and its Retry button probing nothing, forever.
  if (isStale()) return 'no-connection';

  const currentIndex = active.candidates.findIndex((candidate) =>
    transportMatchesCurrentRuntime(
      candidate.kind === 'relay'
        ? { kind: 'relay', relay: candidate.relay }
        : { kind: 'direct', url: candidate.url }
    )
  );

  const higher =
    currentIndex >= 0
      ? active.candidates.slice(0, currentIndex)
      : active.candidates;
  const better = await probeConnectionCandidates(higher, token, {
    fast: true,
    shouldAbort: isStale,
    pinnedServerId: active.pinnedServerId,
  });
  if (isStale()) {
    closeProbeResultTunnel(better);
    return 'no-connection';
  }
  if (better.status === 'ok') {
    await upsertMobileConnection({
      id: active.id,
      label: active.label,
      candidates: active.candidates,
      ...(!active.pinnedServerId && better.serverId ? { pinnedServerId: better.serverId } : {}),
    });
    if (isStale()) {
      closeChosenTransportTunnel(better.transport);
      return 'no-connection';
    }
    switchToTransport(better.transport, token ?? null, {
      runtimeKey: secureTokenKeyOf(active),
    });
    return 'switched';
  }
  // A preferred address that wants a login doesn't mean the current one does:
  // a password login's session cookie belongs to the address it was made on.
  // Check the current session first, and only go to login if it can't be used.
  const betterNeedsLogin = better.status === 'needs-login';
  if (betterNeedsLogin && currentIndex < 0) return 'needs-login';

  if (currentIndex >= 0) {
    if (isStale()) return 'no-connection';
    // Validate against the CAPTURED base URL with the captured token, never
    // the current URL: after a host switch the current URL is a different host
    // and the old credential must not be sent there.
    const check = await checkActiveRuntimeSession(
      { url: selection.apiBaseUrl, clientToken: token },
      { fast: true }
    );
    if (isStale()) return 'no-connection';
    // The server answered and refused the credential: a rejected saved token,
    // an expired password session, or a server that now needs a login. As in
    // the candidate probe, that goes to login; retrying can't fix it.
    if (check === 'auth-rejected') return 'needs-login';
    if (check === 'valid') {
      // A cold launch restores the persisted endpoint but not the bearer,
      // which lives only in memory. `restoreColdLaunchCredential` normally
      // applies it before the first bootstrap; if that secure read failed,
      // the probe above just proved the saved token works here, so apply it
      // now; without it every runtime request 401s unless a session cookie
      // happens to cover for it (password logins).
      const current = active.candidates[currentIndex];
      if (token && current?.kind === 'direct' && getRuntimeBearerTokenSync() !== token.trim()) {
        switchToTransport({ kind: 'direct', url: selection.apiBaseUrl }, token, {
          runtimeKey: secureTokenKeyOf(active),
        });
        return 'switched';
      }
      scheduleCandidateRefresh();
      return 'unchanged';
    }
    if (betterNeedsLogin) return 'needs-login';
  }

  const lower =
    currentIndex >= 0 ? active.candidates.slice(currentIndex + 1) : [];
  if (lower.length === 0) return 'unreachable';
  const fallback = await probeConnectionCandidates(lower, token, {
    fast: true,
    shouldAbort: isStale,
    pinnedServerId: active.pinnedServerId,
  });
  if (isStale()) {
    closeProbeResultTunnel(fallback);
    return 'no-connection';
  }
  if (fallback.status === 'ok') {
    await upsertMobileConnection({
      id: active.id,
      label: active.label,
      candidates: active.candidates,
      ...(!active.pinnedServerId && fallback.serverId ? { pinnedServerId: fallback.serverId } : {}),
    });
    if (isStale()) {
      closeChosenTransportTunnel(fallback.transport);
      return 'no-connection';
    }
    switchToTransport(fallback.transport, token ?? null, {
      runtimeKey: secureTokenKeyOf(active),
    });
    return 'switched';
  }
  if (fallback.status === 'needs-login') return 'needs-login';
  return 'unreachable';
};

let candidateRefreshInFlight = false;

export const refreshActiveConnectionCandidates =
  async (): Promise<CandidateRefreshResult> => {
    if (candidateRefreshInFlight) return 'skipped';
    const active = findActiveConnection();
    if (!active) {
      logConnect('candidates:refresh-skip', { reason: 'no-active-connection' });
      return 'skipped';
    }
    const relay = relayCandidateOf(active);
    if (!relay) {
      logConnect('candidates:refresh-skip', { reason: 'no-relay-candidate' });
      return 'skipped';
    }
    // Capture the selection before the network fetch: an explicit disconnect
    // or host switch while the fetch is pending must not upsert stale LAN
    // candidates into the (possibly deleted) old row.
    const selection = captureReprobeSelection(active);
    const isStale = (): boolean => isReprobeSelectionStale(selection);
    candidateRefreshInFlight = true;
    try {
      const response = await raceWithTimeout(
        RELAY_CONNECT_TIMEOUT_MS,
        runtimeFetch('/api/client-auth/connection/candidates')
          .then((r): Response | null => r)
          .catch(() => null)
      );
      if (!response?.ok) {
        logConnect('candidates:refresh-skip', {
          reason: 'fetch-failed',
          status: response?.status ?? null,
        });
        return 'skipped';
      }
      if (isStale()) {
        logConnect('candidates:refresh-skip', { reason: 'selection-changed' });
        return 'skipped';
      }
      const payload = (await response.json().catch(() => null)) as {
        serverId?: unknown;
        candidates?: unknown;
      } | null;
      if (!payload || payload.serverId !== relay.serverId) {
        logConnect('candidates:refresh-skip', { reason: 'server-id-mismatch' });
        return 'skipped';
      }
      const reported = Array.isArray(payload.candidates)
        ? payload.candidates
        : [];
      const lanUrls: string[] = [];
      const tailscaleUrls: string[] = [];
      for (const entry of reported) {
        if (!entry || typeof entry !== 'object') continue;
        const record = entry as Record<string, unknown>;
        // Tailscale candidates are direct https URLs like LAN ones, but they
        // survive DHCP churn and NAT — learn them alongside LAN addresses.
        // `tunnel` is a configured https public URL (a reverse-proxy host);
        // the server lists it first, so it leads the learned direct URLs.
        if ((record.type !== 'lan' && record.type !== 'tunnel' && record.type !== 'tailscale') || typeof record.url !== 'string') continue;
        try {
          const url = normalizeConnectionUrl(record.url);
          const bucket = record.type === 'tailscale' ? tailscaleUrls : lanUrls;
          if (url && !bucket.includes(url)) bucket.push(url);
        } catch {
          // invalid URL → drop
        }
      }
      if (lanUrls.length === 0 && tailscaleUrls.length === 0) {
        logConnect('candidates:refresh-skip', { reason: 'no-lan-reported' });
        return 'skipped';
      }
      const preservedHttps = directCandidates(active).filter((candidate) =>
        candidate.url.startsWith('https://')
      );
      const next: MobileTransportCandidate[] = [
        ...lanUrls.map((url): MobileTransportCandidate => ({ kind: 'direct', url })),
        ...tailscaleUrls
          .filter((url) => !lanUrls.includes(url))
          .map((url): MobileTransportCandidate => ({ kind: 'direct', url })),
        ...preservedHttps.filter((candidate) => ![...lanUrls, ...tailscaleUrls].includes(candidate.url)),
        { kind: 'relay', relay },
      ];
      const unchanged =
        JSON.stringify(active.candidates.map(serializeCandidate)) ===
        JSON.stringify(next.map(serializeCandidate));
      if (unchanged) return 'unchanged';
      if (isStale()) {
        logConnect('candidates:refresh-skip', { reason: 'selection-changed' });
        return 'skipped';
      }
      logConnect('candidates:refreshed', { directCount: lanUrls.length });
      await upsertMobileConnection({
        id: active.id,
        label: active.label,
        candidates: next,
      });
      return 'updated';
    } finally {
      candidateRefreshInFlight = false;
    }
  };

export const scheduleCandidateRefresh = (): void => {
  if (typeof window === 'undefined') return;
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
    const selection = captureReprobeSelection(active);
    let token: string | undefined;
    if (isCapacitorApp()) {
      if (!active.hasToken) return;
      const readResult = await readSecureToken(secureTokenKeyOf(active));
      if (readResult.status !== 'present') return;
      token = readResult.token;
    } else {
      token = active.clientToken;
    }
    if (!token?.trim()) return;
    // An explicit switch or disconnect while the read was pending already
    // carries its own credential; never overwrite it with this one.
    if (isReprobeSelectionStale(selection) || getRuntimeBearerTokenSync()) return;
    setRuntimeBearerToken(token);
    logConnect('cold-launch:credential-restored');
  })().catch((error: unknown) => {
    console.warn('[mobile-connect] cold-launch credential restore failed', error);
  });
  return coldLaunchCredential;
};

/** Test-only reset for the core single-flight state (per-file isolation). */
export const __resetMobileProbeStateForTests = (): void => {
  reprobeInFlight = null;
  reprobeInFlightKey = '';
  candidateRefreshInFlight = false;
  coldLaunchCredential = null;
  __resetMobileTokenCacheForTests();
};
