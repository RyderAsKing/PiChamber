import { useCallback } from 'react';
import { create } from 'zustand';
import { toClientTimestamp } from '@/lib/pi/server-clock';
import { getSafeStorage, onPageEnd } from '@/stores/utils/safeStorage';

// Per-session turn timing behind the sidebar activity readout.
//
// Pi's lifecycle status remains a bare `busy | retry | idle` union, so a status
// update alone cannot establish a turn boundary. PiChamber session details and
// lifecycle snapshots may additionally carry `runStartedAt`; this module
// adopts that origin when available and otherwise measures the turn on the
// client. It is driven from `PiSessionStore` lifecycle event handling, so a
// row can never count a turn that the catalog calls idle.
//
// Two maps with deliberately different lifetimes:
//
// - `startedAt` — sessions observed active right now. Persisted, so reloading
//   the page resumes the same count instead of restarting it at zero.
// - `settledMs` — how long the turn that just finished took. In memory only:
//   rows show it while the session is unread, and unread state itself does not
//   survive a reload, so persisting it would outlive its only consumer.
//
// A persisted start is a lookup table, never a claim of activity. The daemon
// may provide `runStartedAt` on an active detail or lifecycle/snapshot event;
// first attach and reconnect adopt that authoritative origin. The lifecycle
// status itself still has no boundary: the server calls `SessionStatus.set`
// with `busy` at every step of the agent loop and publishes an event each time,
// so a busy event without `runStartedAt` means "still running", not "just
// started". Reading it as a turn boundary resets every counter on reload.
//
// Turn *ends* are marked: `session.idle` and `session.error` events fire once,
// live, and retire the persisted record.
//
// When the daemon cannot provide that origin, a turn may end and another may
// begin entirely while the tab is gone. Two bounds stand in for the evidence
// the client cannot have:
//
// - a liveness stamp beside the start, refreshed while the session is observed
//   active and stamped precisely as the page hides, compared against this page's
//   navigation start — how long the app was actually absent;
// - an adoption window after load, after which unclaimed records are discarded,
//   which backstops a runtime whose event stream is down, where no live event
//   would ever retire the record.
//
// Nothing else may drop a persisted start. Settles come only from live
// `idle`/`error` events, which fire once; absence of a busy event is not
// evidence of a settled turn. Only the two bounds above expire a record.

type SessionActivityPhase = 'active' | 'settled';

type SessionActivityTimingState = {
  startedAt: ReadonlyMap<string, number>;
  settledMs: ReadonlyMap<string, number>;
};

/** Persisted per session: when this turn began, and when it was last alive. */
type PersistedStart = { start: number; seen: number };

/** Finished turns worth remembering at once; each row only needs its own. */
const SETTLED_LIMIT = 200;
/** A turn running longer than this is treated as a stale record, not a turn. */
const MAX_TURN_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * How long the app may have been gone and still have its counters resumed,
 * measured from the liveness stamp to this page's navigation start — not to
 * "now". Bootstrap latency belongs to this page, not to the absence, and this
 * client has seen 20-second startups; charging those to the gap would refuse
 * a legitimate resume on exactly the slowest machines.
 */
const MAX_AWAY_MS = 30_000;
/** Refresh the persisted stamp at most this often during a long turn. */
const LIVENESS_PERSIST_INTERVAL_MS = 15_000;
/**
 * How long after page load a persisted record may still be adopted. Past this
 * point the app has certainly seen live status, so a record nothing claimed
 * describes a turn that is over — and a turn starting later is a new one that
 * must count from zero.
 */
const RESTORE_ADOPTION_WINDOW_MS = 90_000;
// One key, not one per runtime. These records live for seconds and are keyed by
// instance-unique session IDs, so runtime scoping bought nothing while adding a
// real failure mode: the runtime key is derived from injected globals and is not
// guaranteed stable across early startup, and a read under a key the previous
// page did not write to looks exactly like "no turn was running".
const STORAGE_KEY = 'oc.session-activity.v1';

export const useSessionActivityTimingStore = create<SessionActivityTimingState>(() => ({
  startedAt: new Map(),
  settledMs: new Map(),
}));

/** Last moment each live start was observed active, for the liveness stamp. */
const liveSeen = new Map<string, number>();
let lastPersistAt = 0;

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

let restoredStarts: Map<string, PersistedStart> | null = null;

/** Epoch ms of this page's navigation start; the reference for "how long gone". */
let pageLoadAt = performance.timeOrigin;

const isResumable = (entry: PersistedStart, now: number): boolean => (
  entry.start <= now
  && now - entry.start <= MAX_TURN_AGE_MS
  && entry.seen <= now
  // Negative when this page wrote the stamp itself, which is trivially fresh.
  && pageLoadAt - entry.seen <= MAX_AWAY_MS
);

/** The saved starts. A malformed value is a failed read: live status re-seeds every counter from now. */
const getRestoredStarts = (): Map<string, PersistedStart> => {
  if (restoredStarts) return restoredStarts;
  restoredStarts = new Map();
  let saved: Record<string, PersistedStart | null> | null = null;
  try {
    saved = JSON.parse(getSafeStorage().getItem(STORAGE_KEY) ?? 'null');
  } catch {
    // Malformed.
  }
  const now = Date.now();
  for (const [sessionId, entry] of Object.entries(saved ?? {})) {
    if (typeof entry?.start !== 'number' || typeof entry.seen !== 'number') continue;
    // Rejects stale turns, quiet stamps, and clock-skewed futures rather than
    // rendering a counter that reads days long or negative.
    if (isResumable(entry, now)) restoredStarts.set(sessionId, { start: entry.start, seen: entry.seen });
  }
  return restoredStarts;
};

// Live starts merged over restored-but-unconfirmed ones, so a reload landing
// before the first live status event does not drop the starts those events are
// about to confirm. Restored entries whose stamp has gone quiet are
// dropped here, which is the only way they leave storage.
const persistStarts = (startedAt: ReadonlyMap<string, number>, now: number): void => {
  const payload: Record<string, PersistedStart> = {};
  for (const [sessionId, entry] of getRestoredStarts()) {
    if (isResumable(entry, now)) payload[sessionId] = entry;
  }
  for (const [sessionId, start] of startedAt) {
    payload[sessionId] = { start, seen: liveSeen.get(sessionId) ?? now };
  }

  lastPersistAt = now;
  if (Object.keys(payload).length === 0) getSafeStorage().removeItem(STORAGE_KEY);
  else getSafeStorage().setItem(STORAGE_KEY, JSON.stringify(payload));
};

// The most accurate liveness stamp available: the page is going away and every
// running turn was still running as of now. Writes are immediate (not deferred)
// so this cannot lose the race against a deferred flush on the same event.
const stampLiveness = (): void => {
  const { startedAt } = useSessionActivityTimingStore.getState();
  if (startedAt.size === 0) return;
  const now = Date.now();
  for (const sessionId of startedAt.keys()) liveSeen.set(sessionId, now);
  persistStarts(startedAt, now);
};

onPageEnd(stampLiveness);

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

/** Sets or clears (undefined) one session's entry, keeping the map when nothing changes. */
const withEntry = (
  map: ReadonlyMap<string, number>,
  sessionId: string,
  value: number | undefined,
): ReadonlyMap<string, number> => {
  if (map.get(sessionId) === value) return map;
  const next = new Map(map);
  if (value === undefined) next.delete(sessionId);
  else next.set(sessionId, value);
  return next;
};

/** Moves one session to a running start, a settled duration, or neither, and saves changed starts. */
const setTiming = (
  sessionId: string,
  { startedAt, settledMs }: { startedAt?: number; settledMs?: number },
  now: number,
): void => {
  if (startedAt === undefined) liveSeen.delete(sessionId);
  else liveSeen.set(sessionId, now);

  const state = useSessionActivityTimingStore.getState();
  const nextStarted = withEntry(state.startedAt, sessionId, startedAt);
  let nextSettled = withEntry(state.settledMs, sessionId, settledMs);
  if (nextSettled.size > SETTLED_LIMIT) nextSettled = new Map([...nextSettled].slice(-SETTLED_LIMIT));
  if (nextStarted !== state.startedAt || nextSettled !== state.settledMs) {
    useSessionActivityTimingStore.setState({ startedAt: nextStarted, settledMs: nextSettled });
  }
  if (nextStarted !== state.startedAt) persistStarts(nextStarted, now);
};

/**
 * Event-driven path: one session changed phase, live. Busy repeats throughout a
 * turn and carries no boundary; idle/error fire once and end it, which is why
 * only settling here retires the persisted record.
 */
export const observeSessionActivityTiming = (
  sessionId: string,
  phase: SessionActivityPhase,
): void => {
  const now = Date.now();
  // Past the adoption window the restored records are dropped for good, so a
  // turn that starts later counts from zero instead of inheriting the start of
  // whatever ran before the reload.
  if (now - pageLoadAt > RESTORE_ADOPTION_WINDOW_MS) restoredStarts = new Map();
  const { startedAt } = useSessionActivityTimingStore.getState();
  const start = startedAt.get(sessionId);

  if (phase === 'settled') {
    const wasRestored = getRestoredStarts().delete(sessionId);
    // Only a turn watched from its start yields a duration.
    if (start !== undefined) {
      setTiming(sessionId, { settledMs: Math.max(0, now - start) }, now);
    } else if (wasRestored) {
      persistStarts(startedAt, now);
    }
    return;
  }

  if (start === undefined) {
    setTiming(sessionId, { startedAt: getRestoredStarts().get(sessionId)?.start ?? now }, now);
    return;
  }
  liveSeen.set(sessionId, now);
  // Nothing structural changed, but a long-running turn still needs its stamp
  // refreshed so a reload can tell it apart from one that ended unobserved.
  if (now - lastPersistAt >= LIVENESS_PERSIST_INTERVAL_MS) persistStarts(startedAt, now);
};

/**
 * Server authoritative start for an active turn. Uses the server's
 * `runStartedAt` plus the server-now offset so every client, regardless of
 * local clock, shows the same elapsed time. Falls back to the raw server
 * timestamp when no serverNow is available.
 */
export const adoptServerRunTiming = (
  sessionId: string,
  runStartedAt: number,
  serverNow?: number,
): void => {
  const now = Date.now();
  const clientStartedAt = toClientTimestamp(runStartedAt, serverNow, now);
  if (clientStartedAt === undefined) return;
  // Adopt only if the adjusted start is recent enough to be a live turn.
  if (now - clientStartedAt > MAX_TURN_AGE_MS || clientStartedAt > now + 60_000) return;
  const existing = useSessionActivityTimingStore.getState().startedAt.get(sessionId);
  // Busy/retry events can repeat within one run. Never let a later timestamp
  // move an active counter forward before a live settle boundary.
  if (existing !== undefined && clientStartedAt >= existing) return;
  setTiming(sessionId, { startedAt: clientStartedAt }, now);
};

export const removeSessionActivityTiming = (sessionId: string): void => {
  const wasRestored = getRestoredStarts().delete(sessionId);
  const now = Date.now();
  setTiming(sessionId, {}, now);
  if (wasRestored) persistStarts(useSessionActivityTimingStore.getState().startedAt, now);
};

/**
 * Drops in-memory state and the cached restored-start snapshot — i.e. treats
 * what follows as a fresh page load. Called on a runtime switch, where the
 * previous instance's turns are no longer ours, and by tests. `pageLoadAt`
 * overrides the navigation-start reference so tests can place a load in the
 * past (slow bootstrap, expired window).
 */
export const resetSessionActivityTiming = (options: { pageLoadAt?: number } = {}): void => {
  restoredStarts = null;
  liveSeen.clear();
  lastPersistAt = 0;
  pageLoadAt = options.pageLoadAt ?? Date.now();
  useSessionActivityTimingStore.setState({ startedAt: new Map(), settledMs: new Map() });
};

// ---------------------------------------------------------------------------
// Leaf subscriptions
// ---------------------------------------------------------------------------

export const useSessionActivityStartedAt = (sessionId: string): number | undefined => (
  useSessionActivityTimingStore(useCallback((state) => state.startedAt.get(sessionId), [sessionId]))
);

export const useSessionSettledDurationMs = (sessionId: string): number | undefined => (
  useSessionActivityTimingStore(useCallback((state) => state.settledMs.get(sessionId), [sessionId]))
);

/**
 * Whether a duration exists to render, without subscribing the caller to the
 * value itself — a row uses this to decide between the counter and its normal
 * metadata, and must not re-render every tick to do so.
 */
export const useHasSessionActivityDuration = (sessionId: string, running: boolean): boolean => (
  useSessionActivityTimingStore(useCallback((state) => (
    running ? state.startedAt.has(sessionId) : state.settledMs.has(sessionId)
  ), [running, sessionId]))
);
