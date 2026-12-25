import { create } from 'zustand';
import type { Session } from '@/lib/chat/types';
import { isSessionPinned } from '@/stores/useSessionPinnedStore';
import { resolveGlobalSessionDirectory } from '@/lib/chat/sessionDirectory';

type SessionActivityPhase = 'active' | 'settled';

type SessionOrderingState = {
  rankById: Map<string, number>;
};

export const EMPTY_SESSION_ORDER_RANKS: ReadonlyMap<string, number> = new Map();

const phaseById = new Map<string, SessionActivityPhase>();
const baselineRankById = new Map<string, { created?: number; updated?: number }>();
let lastRank = 0;

export const useSessionOrderingStore = create<SessionOrderingState>(() => ({
  rankById: new Map(),
}));

const nextRank = (): number => {
  lastRank = Math.max(lastRank + 1, Date.now());
  return lastRank;
};

export const observeSessionActivityEvent = (
  sessionId: string,
  phase: SessionActivityPhase,
): void => {
  const previous = phaseById.get(sessionId);
  phaseById.set(sessionId, phase);

  // Sidebar order is last prompt, not last turn stage. Settling, hydrate
  // replay, and repeated busy ticks must not move a row. Only a new
  // `active` observation (the send path) promotes.
  if (phase !== 'active' || previous === 'active') return;
  useSessionOrderingStore.setState((state) => ({
    rankById: new Map(state.rankById).set(sessionId, nextRank()),
  }));
};

export const removeSessionOrdering = (sessionId: string): void => {
  phaseById.delete(sessionId);
  baselineRankById.delete(sessionId);
  useSessionOrderingStore.setState((state) => {
    if (!state.rankById.has(sessionId)) return state;
    const rankById = new Map(state.rankById);
    rankById.delete(sessionId);
    return { rankById };
  });
};

export const resetSessionOrdering = (): void => {
  phaseById.clear();
  baselineRankById.clear();
  lastRank = 0;
  useSessionOrderingStore.setState({ rankById: new Map() });
};

const finiteTime = (value: unknown): number => (
  typeof value === 'number' && Number.isFinite(value) ? value : 0
);

const updatedAt = (session: Session): number => (
  finiteTime(session.time?.updated) || finiteTime(session.time?.created)
);

const createdAt = (session: Session): number => finiteTime(session.time?.created);

const baselineRank = (session: Session, pinned: boolean): number => {
  const existing = baselineRankById.get(session.id);
  const key = pinned ? 'created' : 'updated';
  const existingRank = existing?.[key];
  if (existingRank !== undefined) return existingRank;
  const rank = pinned ? createdAt(session) : updatedAt(session);
  baselineRankById.set(session.id, { ...existing, [key]: rank });
  return rank;
};

/**
 * Raise cached baselines to the sessions' current authoritative timestamps.
 *
 * The frozen baseline keeps live metadata churn from reordering an open list,
 * but a client that slept through a session's whole active→settled cycle never
 * saw the transition that would have promoted its live rank — so its stale
 * baseline pins it in place forever. Call this when an authoritative session
 * SNAPSHOT arrives (global refresh); monotonic, so it can never demote.
 */
export const raiseSessionOrderingBaselines = (sessions: Iterable<Session>): void => {
  const currentRanks = useSessionOrderingStore.getState().rankById;
  let baselinesChanged = false;

  for (const session of sessions) {
    const fresh = updatedAt(session);
    if (currentRanks.get(session.id) !== undefined) {
      // Live ranks are last-prompt order. List stamps must not outrank them.
      continue;
    }
    const existing = baselineRankById.get(session.id);
    if (existing?.updated !== undefined && existing.updated >= fresh) continue;
    baselineRankById.set(session.id, { ...existing, updated: fresh });
    baselinesChanged = true;
  }

  if (baselinesChanged) {
    useSessionOrderingStore.setState((state) => ({ rankById: new Map(state.rankById) }));
  }
};

export const getSessionLifecycleOrderValue = (
  session: Session,
  rankById: ReadonlyMap<string, number>,
  pinned = false,
): number => rankById.get(session.id) ?? baselineRank(session, pinned);

const compareWithPinned = (
  left: Session,
  right: Session,
  leftPinned: boolean,
  rightPinned: boolean,
  rankById: ReadonlyMap<string, number>,
): number => {
  if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;

  const leftFallback = baselineRank(left, leftPinned);
  const rightFallback = baselineRank(right, rightPinned);
  if ((left.parentID ?? null) === (right.parentID ?? null)) {
    const rankDelta = getSessionLifecycleOrderValue(right, rankById, rightPinned)
      - getSessionLifecycleOrderValue(left, rankById, leftPinned);
    if (rankDelta !== 0) return rankDelta;
  }

  const baselineDelta = rightFallback - leftFallback;
  if (baselineDelta !== 0) return baselineDelta;
  const createdDelta = baselineRank(right, true) - baselineRank(left, true);
  if (createdDelta !== 0) return createdDelta;
  return left.id.localeCompare(right.id);
};

/**
 * Comparator for one sort pass. Each session's pinned state
 * (path normalization + pinned-key lookup) is resolved once per pass instead
 * of on every comparison. Do not reuse the returned comparator across pin or
 * runtime changes.
 */
export const createSessionLifecycleComparator = <T = Session>(
  pinnedSessionIds: Set<string>,
  rankById: ReadonlyMap<string, number>,
  getSession: (item: T) => Session = (item) => item as unknown as Session,
): ((left: T, right: T) => number) => {
  const pinnedBySession = new Map<Session, boolean>();
  const pinnedOf = (session: Session): boolean => {
    let pinned = pinnedBySession.get(session);
    if (pinned === undefined) {
      pinned = isSessionPinned(pinnedSessionIds, resolveGlobalSessionDirectory(session), session.id);
      pinnedBySession.set(session, pinned);
    }
    return pinned;
  };
  return (leftItem, rightItem) => {
    const left = getSession(leftItem);
    const right = getSession(rightItem);
    return compareWithPinned(left, right, pinnedOf(left), pinnedOf(right), rankById);
  };
};
