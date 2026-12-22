/**
 * Browser transport for the public Pi event stream: authenticated SSE from the
 * PiChamber server, through `runtimeFetch` so relay mode stays transparent, or
 * a native EventSource where the platform's fetch cannot stream.
 */

import { isRelayModeActive } from '@/lib/relay/runtime-tunnel';
import { refreshRuntimeUrlAuthToken } from '@/lib/runtime-auth';
import { raceSignalAbort } from '@/lib/concurrency';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { getRuntimeUrlResolver } from '@/lib/runtime-url';
import { isCapacitorApp } from '@/lib/platform';
import { recordMobileDiagnostic } from '@/lib/mobile-error-log';
import { isPiEvent, PI_PUBLIC_PROTOCOL_VERSION, PI_STREAM_EPOCH_CAPABILITY, type PiSessionEvent } from './protocol';

const HEARTBEAT_TIMEOUT_MS = 30_000;
const RECONNECT_BACKOFF_BASE_MS = 250;
const RECONNECT_BACKOFF_CAP_VISIBLE_MS = 5_000;
const RECONNECT_BACKOFF_CAP_HIDDEN_OR_OFFLINE_MS = 60_000;
const RECONNECT_BACKOFF_MAX_EXPONENT = 8;
/** SSE connections that never produce a response (or a ready signal) within
 *  this window are torn down; a late response is rejected by the generation
 *  guard instead of adopting a stale attempt. */
const SETUP_TIMEOUT_MS = 10_000;
/** Bounded window for minting the short-lived URL auth token before a
 *  native EventSource connect. */
const AUTH_TOKEN_TIMEOUT_MS = 5_000;
/** The consecutive-failure count only resets after a connection stayed
 *  healthy this long, so a flapping link cannot keep resetting its own
 *  backoff to the base delay. */
const HEALTH_RESET_MS = 30_000;
/** Bounded authoritative health probe used to verify a foreign stream epoch
 *  observed on the wire (and to classify native EventSource errors). */
const EPOCH_PROBE_TIMEOUT_MS = 5_000;
/** Disconnect reasons that mean the runtime refuses this client. */
const AUTH_FAILURE_REASONS = new Set(['sse-auth-401', 'sse-auth-403', 'sse-auth-probe']);

const observedStreamEpochByRuntime = new Map<string, string>();
const MAX_OBSERVED_RUNTIME_EPOCHS = 8;

/** Latest health-verified daemon epoch for one runtime. Send identities use
 * this at call time and reject a missing or changed lifetime. */
export const observePiStreamEpoch = (runtimeKey: string, epoch: string): void => {
  if (!runtimeKey || !epoch || epoch.length > 128) return;
  observedStreamEpochByRuntime.delete(runtimeKey);
  observedStreamEpochByRuntime.set(runtimeKey, epoch);
  while (observedStreamEpochByRuntime.size > MAX_OBSERVED_RUNTIME_EPOCHS) {
    const oldest = observedStreamEpochByRuntime.keys().next();
    if (oldest.done) break;
    observedStreamEpochByRuntime.delete(oldest.value);
  }
};

/**
 * Epoch of the daemon that numbers one session, for sessions on project
 * daemons (sandboxed projects). Returns undefined for a main-daemon session,
 * null for a project session whose daemon epoch is not established yet.
 */
type PiSessionStreamEpochResolver = (runtimeKey: string, sessionId: string) => string | null | undefined;

let sessionStreamEpochResolver: PiSessionStreamEpochResolver | null = null;

/** Install the session store's resolver. Returns an uninstall function that
 *  only removes this resolver. */
export const setPiSessionStreamEpochResolver = (resolver: PiSessionStreamEpochResolver): (() => void) => {
  sessionStreamEpochResolver = resolver;
  return () => {
    if (sessionStreamEpochResolver === resolver) sessionStreamEpochResolver = null;
  };
};

/**
 * Daemon epoch a send is bound to. Without `sessionId`, or for a session on
 * the main daemon, the health-verified main epoch. A session on a project
 * daemon is bound to that daemon's epoch, and to none (the send is refused)
 * until the client has established it.
 */
export const getObservedPiStreamEpoch = (runtimeKey: string = getRuntimeKey(), sessionId?: string): string | undefined => {
  if (sessionId && sessionStreamEpochResolver) {
    const sessionEpoch = sessionStreamEpochResolver(runtimeKey, sessionId);
    if (sessionEpoch !== undefined) return sessionEpoch ?? undefined;
  }
  return observedStreamEpochByRuntime.get(runtimeKey);
};

/**
 * CapacitorHttp patches `fetch` on native mobile. That is correct for ordinary
 * API calls, especially plain-http LAN servers, but its response is buffered
 * rather than exposed as a long-lived ReadableStream. Using it for SSE makes a
 * live event stream appear to work briefly and then stall. Native direct
 * connections use EventSource instead; relay connections must stay on
 * runtimeFetch because the relay is not addressable by the browser.
 */
const shouldUseCapacitorEventSource = (): boolean => (
  isCapacitorApp()
  && !isRelayModeActive()
  && typeof EventSource !== 'undefined'
);

export interface PiStreamHandlers {
  onEvent: (event: PiSessionEvent) => void;
  onReconnect?: () => void;
  onDisconnect?: (reason: string) => void;
  /** The stream observed a stream-epoch transition that an authoritative
   *  health probe verified against the live daemon. The transport has
   *  already reset its own replay cursor and retired the previous epoch
   *  when this fires; unverified foreign epochs never reach it. */
  onEpochChange?: (epoch: string) => void;
  /** A known authorization failure (401/403 on the stream, or confirmed by
   *  a bounded authoritative probe for native EventSource). The transport
   *  stops retrying; the existing auth flow owns recovery. Local work is
   *  never cleared by this callback. */
  onAuthRequired?: () => void;
}

export interface PiStreamOptions {
  fromSequence?: number;
  /** Stream-lifetime id the replay cursor was established under. Sent as the
   *  `streamEpoch` subscribe parameter so the daemon can refuse to replay a
   *  cursor from a retired epoch. When the transport itself verifies an epoch
   *  transition, its own adopted epoch takes precedence. */
  streamEpoch?: string;
  /** Opaque project-daemon resume cursor the owner last accepted (the
   *  `cursor` of the newest event that carried one). The stream then keeps
   *  its own copy current from the frames it receives. */
  cursor?: string;
  /** Runtime identity captured by the owner; old-runtime events are rejected. */
  runtimeKey?: string;
}

export interface PiStreamHandle {
  dispose: () => void;
}

export interface PiRuntimeHealthResult {
  state: 'ready' | 'unavailable';
  protocolVersion: number;
  capabilities: string[];
  /** Opaque stream-lifetime id of the live daemon process, when the runtime
   *  advertises `events.streamEpoch`. */
  streamEpoch?: string;
  error?: { code: string; message?: string };
}

/**
 * Short settled memo for boot-time `GET /api/pi/runtime` bursts.
 *
 * Cold start probes health from several owners at once (config connection
 * check, first-attach open/connect). Genuinely concurrent requests already
 * merge in `runtimeFetch`'s read coalescing; this memo additionally collapses
 * sequential boot probes that land within a few seconds of each other.
 *
 * Safety rules (see `sync-state-invariants`: failure is not empty):
 *
 * - Only `ready` results memoize, for `PI_RUNTIME_HEALTH_MEMO_TTL_MS`.
 *   Unavailable/error results never memoize, so reconnect and retry loops
 *   always observe the live daemon.
 * - Keyed by `getRuntimeKey()` and cleared by `resetPiRuntimeHealthCache()`
 *   (wired through the central runtime-endpoint reset), so a runtime switch
 *   can never serve the previous host's health.
 * - Recovery/reconnect probing inside this module bypasses with
 *   `{ fresh: true }`: the stream-epoch verification probes and the
 *   EventSource auth-classifier probe all pass it, because a stale `ready`
 *   would mask a restarted or unreachable daemon. The reconnect owner
 *   (`reconnect.ts`) also passes `{ fresh: true }`. Boot callers use the
 *   default memoized path.
 */
const PI_RUNTIME_HEALTH_MEMO_TTL_MS = 3_000;

let piRuntimeHealthMemo: { runtimeKey: string; result: PiRuntimeHealthResult; expiresAt: number } | null = null;
let piRuntimeHealthInFlight: { runtimeKey: string; promise: Promise<PiRuntimeHealthResult> } | null = null;

export const resetPiRuntimeHealthCache = (): void => {
  piRuntimeHealthMemo = null;
  piRuntimeHealthInFlight = null;
};

const PI_RUNTIME_HEALTH_TIMEOUT_MS = 10_000;

const isAbortError = (error: unknown): boolean => (
  (error instanceof DOMException || error instanceof Error) && error.name === 'AbortError'
);

/** The response's JSON, or null when it is not JSON. Rejects when `signal` aborts. */
const readHealthBody = async (response: Response, signal: AbortSignal): Promise<{
  state?: unknown;
  protocolVersion?: unknown;
  capabilities?: unknown;
  streamEpoch?: unknown;
  error?: { code?: unknown; message?: unknown };
} | null> => {
  const body: unknown = await raceSignalAbort(() => response.json(), signal).catch((error) => {
    if (isAbortError(error)) throw error;
    return null;
  });
  return body && typeof body === 'object' ? body : null;
};

const unavailable = (code: string, message?: string): PiRuntimeHealthResult => ({
  state: 'unavailable',
  protocolVersion: PI_PUBLIC_PROTOCOL_VERSION,
  capabilities: [],
  error: { code, ...(message ? { message } : {}) },
});

const cloneHealth = (r: PiRuntimeHealthResult): PiRuntimeHealthResult => ({ ...r, capabilities: [...r.capabilities] });

const probeRuntimeHealth = async (
  requestRuntimeKey: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<PiRuntimeHealthResult> => {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, timeoutMs);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });

  try {
    const response = await runtimeFetch('/api/pi/runtime', { signal: controller.signal });
    if (requestRuntimeKey !== getRuntimeKey()) {
      return unavailable('DAEMON_UNAVAILABLE', 'Runtime changed during request');
    }
    if (!response.ok) {
      const isAuthFailure = response.status === 401 || response.status === 403;
      recordMobileDiagnostic('runtime-health', { status: response.status, code: isAuthFailure ? 'auth' : 'http-error' });
      if (isAuthFailure) return unavailable('DAEMON_AUTH_FAILED');
      // The server answers 503 DAEMON_STARTING at once while its daemon's
      // first start is in flight. Only that code is read from the body;
      // every other failure keeps reporting as unavailable.
      const body = response.status === 503 ? await readHealthBody(response, controller.signal) : null;
      return unavailable(body?.error?.code === 'DAEMON_STARTING' ? 'DAEMON_STARTING' : 'DAEMON_UNAVAILABLE');
    }

    const body = await readHealthBody(response, controller.signal);
    if (!body) return unavailable('DAEMON_PROTOCOL_MISMATCH');
    const state = body.state === 'ready' ? 'ready' : 'unavailable';
    const streamEpoch = typeof body.streamEpoch === 'string' && body.streamEpoch.length > 0 && body.streamEpoch.length <= 128
      ? body.streamEpoch
      : undefined;
    if (state === 'ready' && streamEpoch) observePiStreamEpoch(requestRuntimeKey, streamEpoch);
    const { code, message } = body.error ?? {};
    return {
      state,
      protocolVersion: typeof body.protocolVersion === 'number' ? body.protocolVersion : PI_PUBLIC_PROTOCOL_VERSION,
      capabilities: Array.isArray(body.capabilities)
        ? body.capabilities.filter((value): value is string => typeof value === 'string')
        : [],
      ...(streamEpoch ? { streamEpoch } : {}),
      ...(typeof code === 'string' ? { error: { code, ...(typeof message === 'string' ? { message } : {}) } } : {}),
    };
  } catch (error) {
    const isAbort = isAbortError(error);
    recordMobileDiagnostic('runtime-health', { code: isAbort ? 'timeout' : 'unreachable' });
    return unavailable(isAbort ? 'DAEMON_TIMEOUT' : 'DAEMON_UNAVAILABLE');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
};

/** Ask the runtime for its daemon's health. Never rejects. */
export const fetchPiRuntimeHealth = async (
  signal?: AbortSignal,
  runtimeKey: string = getRuntimeKey(),
  options?: { fresh?: boolean; timeoutMs?: number },
): Promise<PiRuntimeHealthResult> => {
  const timeoutMs = options?.timeoutMs ?? PI_RUNTIME_HEALTH_TIMEOUT_MS;
  if (options?.fresh) return probeRuntimeHealth(runtimeKey, timeoutMs, signal);

  const isCurrent = (entry: { runtimeKey: string }) => entry.runtimeKey === runtimeKey && runtimeKey === getRuntimeKey();
  const memo = piRuntimeHealthMemo;
  if (memo && isCurrent(memo) && Date.now() < memo.expiresAt) return cloneHealth(memo.result);
  const probe = async () => {
    const result = await probeRuntimeHealth(runtimeKey, timeoutMs, signal);
    if (result.state === 'ready' && runtimeKey === getRuntimeKey()) {
      piRuntimeHealthMemo = { runtimeKey, result: cloneHealth(result), expiresAt: Date.now() + PI_RUNTIME_HEALTH_MEMO_TTL_MS };
    }
    return result;
  };
  if (signal) return probe();
  // A probe's deadline signal opts it out of runtime-fetch read coalescing,
  // so probes without a signal of their own share one here.
  if (piRuntimeHealthInFlight && isCurrent(piRuntimeHealthInFlight)) {
    return cloneHealth(await piRuntimeHealthInFlight.promise);
  }
  const promise = probe().finally(() => {
    if (piRuntimeHealthInFlight?.promise === promise) piRuntimeHealthInFlight = null;
  });
  piRuntimeHealthInFlight = { runtimeKey, promise };
  return cloneHealth(await promise);
};

interface ConnectionCallbacks {
  onReady: () => void;
  onActivity: () => void;
  onEvent: (event: PiSessionEvent) => void;
}

const dispatchFrame = (data: string, onEvent: (event: PiSessionEvent) => void): void => {
  if (!data.trim()) return;
  try {
    const parsed: unknown = JSON.parse(data);
    if (isPiEvent(parsed)) onEvent(parsed);
  } catch {
    // Payload-free: the frame may hold a transcript.
    recordMobileDiagnostic('stream-frame', { code: 'bad-sse-frame' });
  }
};

/** Open a native EventSource. Returns a function that closes it. */
const openEventSource = (
  query: Record<string, string>,
  { onReady, onActivity, onEvent, onError }: ConnectionCallbacks & { onError: () => void },
): (() => void) => {
  const source = new EventSource(getRuntimeUrlResolver().sse('/api/pi/events', query));
  let closed = false;
  const close = () => {
    closed = true;
    source.removeEventListener('heartbeat', onHeartbeat);
    source.close();
  };
  const onHeartbeat = () => {
    if (!closed) onActivity();
  };
  source.addEventListener('heartbeat', onHeartbeat);
  source.onopen = () => {
    if (!closed) onReady();
  };
  source.onmessage = (event) => {
    if (closed) return;
    onActivity();
    if (typeof event.data === 'string') dispatchFrame(event.data, onEvent);
  };
  source.onerror = () => {
    if (closed) return;
    close();
    onError();
  };
  return close;
};

/** Read the stream through `runtimeFetch`. Returns a function that aborts it. */
const openFetchStream = (
  query: Record<string, string>,
  { onReady, onActivity, onEvent, onDisconnect }: ConnectionCallbacks & { onDisconnect: (reason: string) => void },
): (() => void) => {
  const controller = new AbortController();
  const read = async () => {
    const response = await runtimeFetch('/api/pi/events', {
      headers: { Accept: 'text/event-stream' },
      query,
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      recordMobileDiagnostic('stream-connect', {
        status: response.status,
        code: response.body ? 'http-error' : 'missing-stream-body',
      });
      const isAuthFailure = response.status === 401 || response.status === 403;
      onDisconnect(`sse-${isAuthFailure ? 'auth' : 'status'}-${response.status}`);
      return;
    }

    onReady();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let dataLines: string[] = [];
    const dispatchData = () => {
      dispatchFrame(dataLines.join('\n'), onEvent);
      dataLines = [];
    };
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        dispatchData();
        onDisconnect('sse-eof');
        return;
      }
      onActivity();
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (line.length === 0) dispatchData();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
        newline = buffer.indexOf('\n');
      }
    }
  };
  read().catch((error: unknown) => {
    if (controller.signal.aborted) return;
    const message = error instanceof Error ? error.message.slice(0, 80) : 'fetch-failed';
    recordMobileDiagnostic('stream-connect', { code: 'fetch-failed', detail: message });
    onDisconnect(`sse-error:${message}`);
  });
  return () => controller.abort();
};

const isVisible = (): boolean => typeof document === 'undefined' || document.visibilityState === 'visible';
const isOnline = (): boolean => typeof navigator === 'undefined' || navigator.onLine !== false;

export const createPiEventStream = (
  handlers: PiStreamHandlers,
  options: PiStreamOptions = {},
): PiStreamHandle => {
  const { runtimeKey } = options;
  const isCurrentRuntime = () => !runtimeKey || runtimeKey === getRuntimeKey();
  /** Aborts when the owner disposes the stream. */
  const lifetime = new AbortController();
  const { signal } = lifetime;

  /** Counts connections; callbacks of an older one are ignored. */
  let generation = 0;
  const isCurrent = (connectionId: number) => !signal.aborted && connectionId === generation;
  let closeConnection: (() => void) | null = null;
  let healthyConnection = false;
  /** Consecutive failures, for the backoff. */
  let attempt = 0;
  let resumeRecoveryInFlight = false;
  /** True once any connection of this stream has become ready. Later ready
   *  connections are resubscribes whose epoch must be re-verified. */
  let hasBeenReady = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  /** Runs out when a connection is not ready, or then not alive, in time. */
  let livenessTimer: ReturnType<typeof setTimeout> | undefined;
  let healthResetTimer: ReturnType<typeof setTimeout> | undefined;

  /** Stream lifetime the cursor belongs to: the owner's until a verified
   *  transition replaces it, so `fromSequence` never mixes two sequence
   *  spaces. */
  let currentEpoch: string | null = options.streamEpoch || null;
  // A cursor is meaningful only inside an established stream epoch. The
  // pre-bootstrap recovery stream has neither, so its first request must omit
  // `fromSequence` and let the daemon provide a snapshot baseline.
  let lastSequence = options.fromSequence !== undefined
    ? Math.max(0, options.fromSequence)
    : currentEpoch ? 0 : undefined;
  // Project daemon positions travel separately from the main daemon's
  // `lastSequence`/epoch as one opaque value the server minted.
  let cursor = options.cursor || undefined;
  /** Epochs that a verified transition (or an authoritative rejection)
   *  retired. Frames stamped with a retired epoch are dropped without
   *  further probing — a retired lifetime can never downgrade the cursor. */
  const retiredEpochs = new Set<string>();
  let epochProbeInFlight = false;
  /** First foreign-epoch frame that arrived while the resubscribe probe ran.
   *  A restarted daemon writes its resync snapshot right after attach, so this
   *  may be the only frame of the new lifetime; the probe hands it on. */
  let pendingForeignFrame: { event: PiSessionEvent; connectionId: number } | null = null;
  /** A ready connection whose resubscribe probe was blocked by another probe
   *  still in flight (possibly one for an older, now stale connection). It
   *  is probed once that probe ends. */
  let deferredResubscribeProbe: number | null = null;

  const invalidateConnection = () => {
    generation += 1;
    healthyConnection = false;
    clearTimeout(livenessTimer);
    clearTimeout(healthResetTimer);
    closeConnection?.();
    closeConnection = null;
  };

  const expectLifeWithin = (timeoutMs: number, reason: string, connectionId: number) => {
    clearTimeout(livenessTimer);
    livenessTimer = setTimeout(() => handleDisconnect(reason, connectionId), timeoutMs);
  };

  const markReady = (connectionId: number) => {
    if (!isCurrent(connectionId)) return;
    expectLifeWithin(HEARTBEAT_TIMEOUT_MS, 'heartbeat-timeout', connectionId);
    // A resubscribe may land on a restarted daemon that sends nothing for a
    // session it no longer holds, so no foreign-epoch frame would ever arrive.
    // Verify the stream lifetime once per resubscribe instead. The first
    // connection is attached under the owner's health-verified epoch.
    if (hasBeenReady) void verifyEpochAfterResubscribe(connectionId);
    hasBeenReady = true;
  };

  const markActivity = (connectionId: number) => {
    if (!isCurrent(connectionId)) return;
    resumeRecoveryInFlight = false;
    if (!healthyConnection) {
      healthyConnection = true;
      // Sustained health before resetting the failure count: the connection
      // must stay alive (and liveness-verified) for the whole window, so a
      // link that flaps every few seconds keeps its exponential backoff
      // instead of restarting at the base delay on every blip.
      healthResetTimer = setTimeout(() => {
        attempt = 0;
      }, HEALTH_RESET_MS);
      recordMobileDiagnostic('stream-ready', { code: 'sse' });
      handlers.onReconnect?.();
    }
    expectLifeWithin(HEARTBEAT_TIMEOUT_MS, 'heartbeat-timeout', connectionId);
  };

  const computeBackoff = () => {
    const cap = isVisible() && isOnline()
      ? RECONNECT_BACKOFF_CAP_VISIBLE_MS
      : RECONNECT_BACKOFF_CAP_HIDDEN_OR_OFFLINE_MS;
    const exponent = Math.min(RECONNECT_BACKOFF_MAX_EXPONENT, attempt);
    return Math.min(cap, RECONNECT_BACKOFF_BASE_MS * 2 ** exponent) + Math.floor(Math.random() * 100);
  };

  const retryNow = () => {
    reconnectTimer = undefined;
    attempt += 1;
    void connect();
  };

  const scheduleReconnect = (reason: string) => {
    if (signal.aborted || reconnectTimer !== undefined) return;
    recordMobileDiagnostic('stream-reconnect', { code: reason });
    reconnectTimer = setTimeout(retryNow, computeBackoff());
  };

  /** Wake a pending backoff immediately (online / visible / resume). The
   *  pending timer is the single gate, so only one wake can act, and the
   *  woken attempt still counts as a failure attempt. */
  const wakePendingReconnect = () => {
    if (reconnectTimer === undefined) return;
    clearTimeout(reconnectTimer);
    retryNow();
  };

  const handleDisconnect = (reason: string, connectionId: number) => {
    if (!isCurrent(connectionId)) return;
    invalidateConnection();
    if (AUTH_FAILURE_REASONS.has(reason)) {
      // Known authorization failure. Stop the retry loop: the existing auth
      // flow owns recovery, and starts a new stream when it is done.
      recordMobileDiagnostic('stream-auth', { code: reason });
      handlers.onDisconnect?.(reason);
      handlers.onAuthRequired?.();
      return;
    }
    handlers.onDisconnect?.(reason);
    if (reason !== 'runtime-change') scheduleReconnect(reason);
  };

  /** Bounded authoritative probe. It must observe the live daemon, never the
   *  boot memo, which would mask a restart. */
  const probeHealth = () => fetchPiRuntimeHealth(signal, runtimeKey, { fresh: true, timeoutMs: EPOCH_PROBE_TIMEOUT_MS });

  /** An EventSource error has no status: ask whether the runtime refuses this
   *  client. A probe that cannot complete is transient; never invent a 401. */
  const handleSourceError = async (connectionId: number) => {
    recordMobileDiagnostic('stream-disconnect', { code: 'sse-error' });
    clearTimeout(livenessTimer);
    const health = await probeHealth();
    handleDisconnect(health.error?.code === 'DAEMON_AUTH_FAILED' ? 'sse-auth-probe' : 'sse-error', connectionId);
  };

  const handleEvent = (event: PiSessionEvent, connectionId: number) => {
    if (!isCurrent(connectionId)) return;
    if (!isCurrentRuntime()) {
      handleDisconnect('runtime-change', connectionId);
      return;
    }
    // Frames from a project daemon (`stream`) and server-made move notices
    // are outside the main daemon's sequence space: they never move the
    // main cursor or epoch. The store checks each project stream's epoch.
    if (typeof event.stream === 'string' || event.name === 'session.moved') {
      if (typeof event.cursor === 'string' && event.cursor.length > 0) cursor = event.cursor;
      markActivity(connectionId);
      handlers.onEvent(event);
      return;
    }
    const { streamEpoch } = event;
    if (streamEpoch && streamEpoch !== currentEpoch) {
      if (retiredEpochs.has(streamEpoch)) {
        // A retired daemon lifetime re-appeared on the wire: stale or
        // replayed frame. Never deliver it and never downgrade the cursor.
        recordMobileDiagnostic('stream-epoch', { code: 'retired-frame' });
        return;
      }
      if (currentEpoch !== null) {
        // A foreign epoch on an established stream. The wire frame alone is
        // not authoritative: verify it against the runtime health endpoint
        // before resetting the replay cursor or notifying the owner. Frames
        // are dropped while a probe runs; the first is kept for a resubscribe
        // probe to hand on (see `verifyEpochAfterResubscribe`).
        if (epochProbeInFlight) pendingForeignFrame ??= { event, connectionId };
        else void verifyForeignEpoch(event, streamEpoch, connectionId);
        return;
      }
      // First contact with no established baseline.
      currentEpoch = streamEpoch;
      handlers.onEpochChange?.(streamEpoch);
    }
    lastSequence = Math.max(lastSequence ?? 0, event.sequence);
    markActivity(connectionId);
    handlers.onEvent(event);
  };

  /** Health verified a restart: retire the old epoch, move the replay cursor
   *  to the new sequence space, and notify the owner. */
  const adoptEpoch = (epoch: string, sequence: number | undefined, code: string) => {
    if (currentEpoch !== null) retiredEpochs.add(currentEpoch);
    currentEpoch = epoch;
    lastSequence = sequence;
    recordMobileDiagnostic('stream-epoch', { code });
    handlers.onEpochChange?.(epoch);
  };

  /** Ask health for the live epoch, one probe at a time. */
  const probeEpoch = async (connectionId: number, decide: (health: PiRuntimeHealthResult) => void): Promise<void> => {
    epochProbeInFlight = true;
    try {
      const health = await probeHealth();
      if (isCurrent(connectionId)) decide(health);
    } finally {
      epochProbeInFlight = false;
    }
  };

  const runDeferredResubscribeProbe = () => {
    const connectionId = deferredResubscribeProbe;
    deferredResubscribeProbe = null;
    if (connectionId !== null && isCurrent(connectionId)) void verifyEpochAfterResubscribe(connectionId);
  };

  /** Authoritatively verify a foreign stream epoch before establishing it as
   *  the new baseline. Only a live daemon health probe can confirm the
   *  transition; anything else is dropped (and retired when contradicted),
   *  and an unverifiable frame re-establishes the stream instead. */
  const verifyForeignEpoch = async (event: PiSessionEvent, epoch: string, connectionId: number): Promise<void> => {
    await probeEpoch(connectionId, (health) => {
      if (health.state === 'ready' && health.streamEpoch === epoch) {
        adoptEpoch(epoch, event.sequence, 'verified');
        markActivity(connectionId);
        handlers.onEvent(event);
      } else if (health.error?.code === 'DAEMON_AUTH_FAILED') {
        handleDisconnect('sse-auth-probe', connectionId);
      } else if (health.state === 'ready') {
        // The live daemon contradicts the frame: it was emitted by a retired
        // lifetime. Reject it without touching the cursor.
        retiredEpochs.add(epoch);
        recordMobileDiagnostic('stream-epoch', { code: 'rejected' });
      } else {
        // The probe could not confirm anything (unavailable/timeout). Do not
        // adopt, do not reject wholesale: re-establish the stream under a
        // fresh health gate through the normal reconnect loop.
        recordMobileDiagnostic('stream-epoch', { code: 'unverified' });
        handleDisconnect('epoch-unverified', connectionId);
      }
    });
    pendingForeignFrame = null;
    runDeferredResubscribeProbe();
  };

  /** One bounded health probe after a resubscribe. A different live epoch is
   *  adopted exactly like a verified foreign frame. An unchanged or
   *  unverifiable result changes nothing; later frames or reconnects still go
   *  through the frame-driven verification. A foreign frame held back while
   *  the probe ran is then delivered when the probe adopted its epoch, or
   *  verified on its own otherwise. */
  const verifyEpochAfterResubscribe = async (connectionId: number): Promise<void> => {
    if (currentEpoch === null) return;
    if (epochProbeInFlight) {
      deferredResubscribeProbe = connectionId;
      return;
    }
    await probeEpoch(connectionId, ({ state, streamEpoch }) => {
      if (state !== 'ready' || !streamEpoch || streamEpoch === currentEpoch || retiredEpochs.has(streamEpoch)) return;
      adoptEpoch(streamEpoch, undefined, 'verified-on-resubscribe');
    });
    const pending = pendingForeignFrame;
    pendingForeignFrame = null;
    if (pending) handleEvent(pending.event, pending.connectionId);
    runDeferredResubscribeProbe();
  };

  /** EventSource cannot carry the bearer header `runtimeFetch` uses, so it
   *  needs the short-lived URL token; a hung request must not stall it. */
  const mintUrlAuthToken = async (): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('url-token-timeout')), AUTH_TOKEN_TIMEOUT_MS);
    });
    await Promise.race([refreshRuntimeUrlAuthToken(), timeout]).finally(() => clearTimeout(timer));
  };

  const subscribeQuery = (): Record<string, string> => ({
    ...(lastSequence !== undefined ? { fromSequence: String(lastSequence) } : {}),
    // The epoch the replay cursor belongs to. The daemon compares it with its
    // own stream lifetime: a cursor from a retired epoch can never be
    // replayed, even when the new daemon's sequence numerically overtook it.
    ...(currentEpoch ? { streamEpoch: currentEpoch } : {}),
    // Opaque resume position of every project daemon (sandboxed projects),
    // taken verbatim from the newest frame that carried one.
    ...(cursor ? { cursor } : {}),
    // Capability negotiation. This client understands the restart-safe stream
    // epoch; a server treats a subscriber without this marker as a legacy
    // client and falls back to a snapshot baseline instead of replaying a
    // cursor it cannot epoch-verify. The marker alone is non-secret and stable.
    capabilities: PI_STREAM_EPOCH_CAPABILITY,
  });

  const connect = async (): Promise<void> => {
    if (signal.aborted) return;
    generation += 1;
    const connectionId = generation;
    const usesEventSource = shouldUseCapacitorEventSource();
    if (isCurrentRuntime() && usesEventSource) {
      try {
        await mintUrlAuthToken();
      } catch {
        if (!isCurrent(connectionId)) return;
        recordMobileDiagnostic('stream-auth', { code: 'url-token-unavailable' });
        handleDisconnect('sse-auth-token-unavailable', connectionId);
        return;
      }
      if (!isCurrent(connectionId)) return;
    }
    if (!isCurrentRuntime()) {
      handleDisconnect('runtime-change', connectionId);
      return;
    }
    expectLifeWithin(SETUP_TIMEOUT_MS, 'sse-setup-timeout', connectionId);
    const callbacks: ConnectionCallbacks = {
      onReady: () => markReady(connectionId),
      onActivity: () => markActivity(connectionId),
      onEvent: (event) => handleEvent(event, connectionId),
    };
    closeConnection = usesEventSource
      ? openEventSource(subscribeQuery(), { ...callbacks, onError: () => void handleSourceError(connectionId) })
      : openFetchStream(subscribeQuery(), { ...callbacks, onDisconnect: (reason) => handleDisconnect(reason, connectionId) });
  };

  const handleWakeSignal = () => {
    if (isVisible() && isOnline()) wakePendingReconnect();
  };

  const handleSystemResume = () => {
    if (!shouldUseCapacitorEventSource()) return;
    if (resumeRecoveryInFlight) {
      wakePendingReconnect();
      return;
    }
    resumeRecoveryInFlight = true;
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    invalidateConnection();
    // WKWebView can preserve a dead EventSource across suspension without
    // firing `error`. Replace it locally instead of reporting a daemon
    // disconnect: the app may still be waiting for its network resume probe,
    // and the resumed stream already replays from `lastSequence` (or receives
    // a snapshot when the replay window has expired).
    scheduleReconnect('system-resume');
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('pichamber:system-resume', handleSystemResume, { signal });
    window.addEventListener('online', handleWakeSignal, { signal });
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleWakeSignal, { signal });
  }

  void connect();

  return {
    dispose: () => {
      lifetime.abort();
      clearTimeout(reconnectTimer);
      invalidateConnection();
    },
  };
};
