import { isCapacitorApp } from '@/lib/platform';
import { getRuntimeBearerTokenSync, setRuntimeBearerToken } from '@/lib/runtime-auth';
import {
  getRuntimeApiBaseUrl,
  getRuntimeEndpointGeneration,
  getRuntimeKey,
  switchRuntimeEndpoint,
} from '@/lib/runtime-switch';
import { recordMobileDiagnostic } from '@/lib/mobile-error-log';
import type { PairingEndpointCandidate } from '@/lib/connectionPayload';
import {
  MOBILE_FAST_PROBE_TIMEOUT_MS,
  type AutoConnectOutcome,
  type LiveTransport,
  type MobileSavedConnection,
  type MobileTransportCandidate,
  type ProbeResult,
  type ReprobeOutcome,
} from './mobileConnectionTypes';
import {
  directCandidatesFromUrl,
  getConnectionStorageKey,
  isSameConnectionUrl,
  readConnections,
  readSavedToken,
  secureTokenKeyOf,
  upsertMobileConnection,
  migrateLegacyInlineTokens,
  __resetMobileTokenCacheForTests,
} from './mobileConnectionStorage';
import {
  checkSession,
  fetchSession,
  identifyServer,
  isOtherServer,
  logConnect,
  type SessionCheck,
} from './mobileServerRequests';

export const probeConnectionCandidates = async (
  candidates: MobileTransportCandidate[],
  token: string | undefined,
  options: { fast?: boolean; shouldAbort?: () => boolean; pinnedServerId?: string } = {}
): Promise<ProbeResult> => {
  const { fast, shouldAbort, pinnedServerId } = options;
  const timeoutMs = fast ? MOBILE_FAST_PROBE_TIMEOUT_MS : undefined;
  let wrongServerSeen = false;
  for (const candidate of candidates) {
    if (shouldAbort?.()) break;
    const url = getConnectionStorageKey(candidate.url);
    // Credential-free identity check first: the bearer token is only sent
    // to /auth/session after the server's identity (when known) verifies.
    const identity = await identifyServer(url, timeoutMs);
    if (shouldAbort?.()) break;
    if (!identity.reachable) continue;
    if (isOtherServer(identity, pinnedServerId)) {
      logConnect('probe:server-id-mismatch', { url });
      wrongServerSeen = true;
      continue;
    }
    const session = await checkSession(await fetchSession(url, token, timeoutMs));
    if (shouldAbort?.()) break;
    if (session.result === 'unreachable') continue;
    const needsToken =
      !token && isCapacitorApp() && !session.authDisabled && session.scope !== 'client';
    if (session.result === 'needs-login' || needsToken) return { status: 'needs-login' };
    return { status: 'ok', transport: { url, serverId: identity.serverId } };
  }
  return wrongServerSeen ? { status: 'unreachable', reason: 'wrong-server' } : { status: 'unreachable' };
};

/** Saves the connection as last used and moves the app to the address that answered for it. */
const adoptTransport = (
  connection: MobileSavedConnection,
  { url, serverId }: LiveTransport,
  token: string | undefined
): void => {
  upsertMobileConnection({
    id: connection.id,
    label: connection.label,
    candidates: connection.candidates,
    // Trust on first use: the identity it reported before it was trusted.
    pinnedServerId: serverId,
  });
  switchRuntimeEndpoint({ apiBaseUrl: url, clientToken: token ?? null, runtimeKey: secureTokenKeyOf(connection) });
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
  if (isStale()) return { status: 'no-candidate' };
  if (result.status !== 'ok') return { status: result.status, label };
  adoptTransport(candidate, result.transport, saved.token);
  return { status: 'connected' };
};

export const establishLiveTransport = async (
  candidates: MobileTransportCandidate[],
  pinnedServerId?: string,
): Promise<LiveTransport | null> => {
  for (const candidate of candidates) {
    const url = getConnectionStorageKey(candidate.url);
    // Checked before any credential is sent there
    // (redemption secret, password login, or stored bearer).
    const identity = await identifyServer(url);
    logConnect('establish:health', { ok: identity.reachable, status: identity.status });
    if (!identity.reachable) continue;
    if (isOtherServer(identity, pinnedServerId)) {
      logConnect('establish:server-id-mismatch', { url });
      continue;
    }
    return { url, serverId: identity.serverId };
  }
  return null;
};

/** The link's addresses, best first: by priority, then https before http. */
export const pairingCandidatesToMobile = (
  candidates: PairingEndpointCandidate[]
): MobileTransportCandidate[] =>
  [...candidates]
    .sort((left, right) =>
      (left.priority ?? 100) - (right.priority ?? 100)
      || Number(right.url.startsWith('https://')) - Number(left.url.startsWith('https://')))
    .flatMap(({ url }) => directCandidatesFromUrl(url));

const checkActiveRuntimeSession = async (
  apiBaseUrl: string,
  token: string | undefined
): Promise<SessionCheck['result']> => {
  const url = getConnectionStorageKey(apiBaseUrl);
  if (!(await identifyServer(url, MOBILE_FAST_PROBE_TIMEOUT_MS)).reachable) return 'unreachable';
  return (await checkSession(await fetchSession(url, token, MOBILE_FAST_PROBE_TIMEOUT_MS))).result;
};

export const isActiveRuntimeConnection = (connection: MobileSavedConnection): boolean => {
  const runtimeKey = getRuntimeKey();
  return Boolean(runtimeKey) && secureTokenKeyOf(connection) === runtimeKey;
};

const findActiveConnection = (): MobileSavedConnection | null =>
  readConnections().find(isActiveRuntimeConnection) ?? null;

// ---------------------------------------------------------------------------
// A check takes a while, and what it finds must not undo what happened since: a
// disconnect, another server, or saved addresses that changed. So the
// selection is compared before each step that uses a token, sends anything,
// saves, or switches.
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
 * probes, cold-start classification, and online/resume wakes) shares one
 * in-flight probe per selection: one round of requests, one switch. A distinct
 * selection while one is in flight serializes behind it — never parallel — so
 * the older probe can discard its answer before the fresh selection probes.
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
  if (isStale()) return 'superseded';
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
    if (isStale()) return 'superseded';
    if (result.status !== 'ok') return result.status;
    adoptTransport(active, result.transport, token);
    return 'switched';
  };

  const currentIndex = active.candidates.findIndex(({ url }) => isSameConnectionUrl(url, apiBaseUrl));
  if (currentIndex < 0) return moveToFirstOf(active.candidates);

  const better = await moveToFirstOf(active.candidates.slice(0, currentIndex));
  if (better === 'switched' || better === 'superseded') return better;

  // A preferred address that wants a login doesn't mean the current one does:
  // a password login's session cookie belongs to the address it was made on.
  // Check the current session first, and only go to login if it can't be used.
  //
  // Validate against the CAPTURED base URL with the captured token, never
  // the current URL: after a host switch the current URL is a different host
  // and the old credential must not be sent there.
  const check = await checkActiveRuntimeSession(apiBaseUrl, token);
  if (isStale()) return 'superseded';
  if (check === 'valid') {
    // A cold launch restores the persisted endpoint but not the bearer,
    // which lives only in memory. `restoreColdLaunchCredential` normally
    // applies it before the first bootstrap; if that secure read failed,
    // the probe above just proved the saved token works here, so apply it
    // now; without it every runtime request 401s unless a session cookie
    // happens to cover for it (password logins).
    if (!token || getRuntimeBearerTokenSync() === token.trim()) return 'unchanged';
    switchRuntimeEndpoint({ apiBaseUrl, clientToken: token, runtimeKey: secureTokenKeyOf(active) });
    return 'switched';
  }
  // The server answered and refused the credential: a rejected saved token,
  // an expired password session, or a server that now needs a login. As in
  // the candidate probe, that goes to login; retrying can't fix it.
  if (check === 'needs-login' || better === 'needs-login') return 'needs-login';
  return moveToFirstOf(active.candidates.slice(currentIndex + 1));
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
  coldLaunchCredential = null;
  __resetMobileTokenCacheForTests();
};
