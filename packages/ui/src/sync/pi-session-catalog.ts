/**
 * Live session catalog — runtime-scoped metadata for every Pi session the
 * connected runtime knows about.
 *
 * The catalog is the single live source of truth for "is this session busy,
 * what is its title, when did it update". Transcripts live separately in
 * `PiSessionStore.reducer.bySession` (LRU-capped). The catalog holds metadata
 * only — no messages, no parts — and is keyed by session id with a per-
 * directory membership index for sidebar / header / mobile lists.
 *
 * Membership semantics:
 *
 * - A successful per-directory `listSessions` replaces that directory's
 *   membership. Other directories are not touched.
 * - A failed per-directory list flips that directory's status to `'failed'`
 *   but never deletes prior rows. Failure is not empty success.
 * - Pi events update rows in place: `session.lifecycle` flips `lifecycle`,
 *   rename/title updates `title`, archive toggles `archived`, delete removes
 *   the row, create inserts a row.
 *
 * Reference hygiene (per the perf checklist): a mutation clones only the
 * fields it actually touches and only the directories whose membership
 * changed. Unrelated rows and unrelated directories keep their previous
 * references so a background busy event for one session cannot rebuild
 * unrelated sidebar row objects.
 */

import { mapWithConcurrency } from '@/lib/concurrency';
import { normalizePath } from '@/lib/pathNormalization';
import type { Session } from '@/lib/chat/types';
import { getGlobalSessionDirectories } from './global-session-directory';


import type { PiSessionListItem, PiPendingInputSummary } from '@/lib/pi/protocol';
import { isValidPendingInputSummary } from '@/lib/pi/protocol';
import type { PiRetryInfo, PiSessionId, PiSessionPendingSwitch } from '@/lib/pi/types';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Live lifecycle mirror. The reducer's `PiReducerSessionState.lifecycle` is
 * the source of truth while a transcript is resident; the catalog row
 * carries the same value so the sidebar can still render a status dot for
 * sessions the LRU has evicted.
 */
export type LiveSessionLifecycle = 'idle' | 'busy' | 'retry' | 'error';

/** Per-directory list lifecycle. `'idle'` means the catalog has never tried. */
export type DirectoryListStatus = 'idle' | 'loading' | 'ready' | 'failed';

/**
 * Metadata-only session record. No messages, no parts — those live in
 * `reducer.bySession`. The `hydrated` flag is a pointer into the reducer,
 * not a copy of it; consumers that need a transcript must call
 * `ensureHydrated(id)` and read from the reducer.
 */
export interface LiveSessionRecord {
  /** Stable session identity (server-confirmed). */
  id: PiSessionId;
  /** Normalized directory that owns this session. */
  directory: string;
  /** Parent session id for forks / clones, or null. */
  parentId: PiSessionId | null;
  /** Display title — the most recent title the catalog has seen. */
  title: string;
  /** Whether the session is hidden from the active sidebar. */
  archived: boolean;
  /** When the session was archived (ms epoch), from the server's listing or
   *  this client's own archive. Absent while not archived, and when unknown
   *  (auto-delete never acts on an unknown time). */
  archivedAt?: number;
  /** Server-confirmed creation timestamp (ms epoch). */
  createdAt: number;
  /** Last activity timestamp the catalog has observed (ms epoch). */
  updatedAt: number;
  /** Optional message preview from the listing API. */
  preview?: string;
  /** Optional message count from the listing API. */
  messageCount?: number;
  /** The session's project runs Pi in a sandbox. The listing is
   *  authoritative: a row without the flag is not sandboxed. */
  sandboxed?: true;
  /** The session finishes its turn in its old daemon, then switches to the
   *  project's new sandbox mode. Authoritative from the listing like
   *  `sandboxed`: a row without it has no pending switch. */
  pendingSwitch?: PiSessionPendingSwitch;
  /** Live lifecycle mirror — see `LiveSessionLifecycle`. */
  lifecycle: LiveSessionLifecycle;
  /** Retry countdown/error context while `lifecycle` is `retry`. */
  retry?: PiRetryInfo;
  /** Pending-input summary for "sessions needing input". `null` means the
   *  daemon authoritatively reports nothing pending; `undefined` means
   *  unknown (older server, or never observed). Absent observations keep
   *  the current value — unknown never clears a known state. */
  pendingInput?: PiPendingInputSummary | null;
  /** The daemon is writing this session's title from its prompt right now,
   *  automatically on a new chat's first prompt or on an explicit
   *  regeneration. Event-driven only: a listing never carries it, so it
   *  survives a list unchanged and is cleared solely by the daemon's own
   *  `session.title` end, a deletion, or a fresh snapshot baseline. */
  titleGenerating?: true;
  /** True iff the session's transcript currently lives in `reducer.bySession`. */
  hydrated: boolean;
}

export interface PiSessionCatalogState {
  /** All known sessions keyed by id. Reference-stable for unaffected entries. */
  byId: ReadonlyMap<PiSessionId, LiveSessionRecord>;
  /** Per-directory membership, in the order the listing API returned them. */
  byDirectory: ReadonlyMap<string, readonly PiSessionId[]>;
  /** Per-directory list lifecycle. */
  listStatusByDirectory: ReadonlyMap<string, DirectoryListStatus>;
}

export const initialCatalog = (): PiSessionCatalogState => ({
  byId: new Map(),
  byDirectory: new Map(),
  listStatusByDirectory: new Map(),
});

/**
 * Insert a minimal catalog row for a session that has not been listed by
 * any directory's RPC yet. Stubs carry only the identity, the event's
 * directory, and the lifecycle from the payload so the sidebar can render
 * the session as busy. The row is replaced wholesale when the directory's
 * listing finally lands; `applyDirectoryListToCatalog` preserves a non-idle
 * lifecycle on that path so a stub never gets downgraded to idle by a slow
 * list.
 */
export const upsertStubRecord = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  directory: string,
  lifecycle: LiveSessionLifecycle,
  now?: number,
): PiSessionCatalogState => {
  if (state.byId.has(sessionId)) return state;
  const normalized = normalizedDirectory(directory);
  const timestamp = now ?? Date.now();
  const record: LiveSessionRecord = {
    id: sessionId,
    directory: normalized,
    parentId: null,
    title: '',
    archived: false,
    createdAt: timestamp,
    updatedAt: timestamp,
    lifecycle,
    hydrated: false,
  };
  const nextById = new Map(state.byId);
  nextById.set(sessionId, record);
  const prior = state.byDirectory.get(normalized);
  const nextByDirectory = new Map(state.byDirectory);
  if (prior && prior.includes(sessionId)) {
    nextByDirectory.set(normalized, prior);
  } else if (prior) {
    nextByDirectory.set(normalized, [sessionId, ...prior]);
  } else {
    nextByDirectory.set(normalized, [sessionId]);
  }
  return { ...state, byId: nextById, byDirectory: nextByDirectory };
};

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const normalizedDirectory = (directory: string): string =>
  normalizePath(directory) ?? directory;

/** Structural equality for pending-input summaries (`null` vs value vs unknown are all distinct). */
export const pendingInputEqual = (
  left: PiPendingInputSummary | null | undefined,
  right: PiPendingInputSummary | null | undefined,
): boolean => {
  if (left === undefined || right === undefined) return left === right;
  if (left === null || right === null) return left === right;
  return left.count === right.count && left.kind === right.kind && left.since === right.since;
};

/** Stable record signature for narrow no-op detection. */
const recordsStructurallyEqual = (left: LiveSessionRecord, right: LiveSessionRecord): boolean => (
  left.id === right.id
  && left.directory === right.directory
  && left.parentId === right.parentId
  && left.title === right.title
  && left.archived === right.archived
  && left.archivedAt === right.archivedAt
  && left.createdAt === right.createdAt
  && left.updatedAt === right.updatedAt
  && left.preview === right.preview
  && left.messageCount === right.messageCount
  && left.sandboxed === right.sandboxed
  && left.pendingSwitch?.to === right.pendingSwitch?.to
  && left.lifecycle === right.lifecycle
  && left.retry === right.retry
  && left.hydrated === right.hydrated
  && left.titleGenerating === right.titleGenerating
  && pendingInputEqual(left.pendingInput, right.pendingInput)
);

/** Drop the prior membership for `directory` and seed `next`. The order in
 *  `next` is preserved by the caller (typically the listing API's order).
 *  A row is removed from `byId` only when no other directory still owns
 *  it — a session that has moved A → B must keep its B row when A's
 *  listing comes back without it. */
const replaceDirectoryMembership = (
  byId: Map<PiSessionId, LiveSessionRecord>,
  byDirectory: Map<string, readonly PiSessionId[]>,
  directory: string,
  next: readonly PiSessionId[],
): void => {
  const prior = byDirectory.get(directory) ?? [];
  for (const id of prior) {
    if (next.includes(id)) continue;
    // Only drop the row if this session does not belong to any other
    // directory in the catalog. A record whose `directory` is still `B`
    // means B's listing owns it; A's stale entry must not erase it.
    const record = byId.get(id);
    const ownedElsewhere = record && record.directory !== directory;
    if (!ownedElsewhere) {
      byId.delete(id);
    }
  }
  byDirectory.set(directory, [...next]);
};

const retryInfoEqual = (left: PiRetryInfo | undefined, right: PiRetryInfo | undefined): boolean => (
  left === right || (
    !!left && !!right
    && left.attempt === right.attempt
    && left.next === right.next
    && left.message === right.message
  )
);

/**
 * Ordering gate for a listing's `live` observation. The caller owns event
 * ordering: it returns true only when `sequence` (sampled by the daemon in
 * the current stream epoch) is not older than the newest accepted
 * lifecycle-bearing event for that session. Without a gate the observation
 * is ignored.
 */
export interface DirectoryListLiveOptions {
  acceptLiveObservation?: (sessionId: PiSessionId, sequence: number, item: PiSessionListItem) => boolean;
  /** Ordering gate for a listing's `inputState` observation. Mirrors the
   *  `live` gate: an observation is accepted only when its sequence is not
   *  older than the newest accepted pending-input observation for that
   *  session. Without a gate the observation is ignored (unknown). */
  acceptPendingInputObservation?: (sessionId: PiSessionId, sequence: number, item: PiSessionListItem) => boolean;
}

/**
 * Apply a successful listing for one directory. Replaces that directory's
 * membership; other directories are untouched. Returns a new state object
 * only when the result actually changes; returns the input otherwise so
 * unaffected subscribers see a stable reference.
 */
export const applyDirectoryListToCatalog = (
  state: PiSessionCatalogState,
  directory: string,
  items: readonly PiSessionListItem[],
  now: number,
  options?: DirectoryListLiveOptions,
): PiSessionCatalogState => {
  const normalized = normalizedDirectory(directory);
  const nextIds: PiSessionId[] = [];
  let nextById: Map<PiSessionId, LiveSessionRecord> | null = null;
  let nextByDirectory: Map<string, readonly PiSessionId[]> | null = null;

  for (const item of items) {
    const session = item?.session;
    if (!session?.id || !session.directory) continue;
    const sessionDirectory = normalizedDirectory(session.directory);
    if (sessionDirectory !== normalized) continue; // cross-directory leakage guard
    // `timeArchived === 0` is the restored-session convention (see
    // `sync/DOCUMENTATION.md`); classify as active even when the raw
    // `archived` flag is true so the catalog archive filter matches
    // `listUiSessionsFromCatalog`.
    const isArchived = typeof session.timeArchived === 'number'
      ? session.timeArchived > 0
      : Boolean(session.archived);
    const existing = state.byId.get(session.id);
    const listedUpdatedAt = typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)
      ? item.updatedAt
      : (typeof session.updatedAt === 'number' && Number.isFinite(session.updatedAt)
        ? session.updatedAt
        : now);
    // A resident runtime's sampled lifecycle replaces the row's lifecycle
    // only when the caller proves it is not older than accepted events. An
    // absent observation is unknown: keep the event-driven mirror.
    const live = item.live && options?.acceptLiveObservation?.(session.id, item.live.sequence, item)
      ? item.live
      : undefined;
    const lifecycle: LiveSessionLifecycle = live ? live.lifecycle : (existing?.lifecycle ?? 'idle');
    const listedRetry = live?.lifecycle === 'retry' ? (live.retry ?? {}) : undefined;
    const retry = live
      ? (retryInfoEqual(existing?.retry, listedRetry) ? existing?.retry : listedRetry)
      : existing?.retry;
    // A listing's `inputState` rides the same gate as `live`: an absent
    // field is unknown (keep the event-driven value), and an observation
    // older than an accepted pending-input update must not overwrite it.
    // `null` is authoritative empty and is adopted like any newer value.
    // A malformed summary is unknown too: keep the current value, never
    // adopt it and never treat it as empty.
    const rawInput = item.inputState
      && options?.acceptPendingInputObservation?.(session.id, item.inputState.sequence, item)
      ? item.inputState.pending
      : undefined;
    const observedInput = rawInput === undefined || rawInput === null || isValidPendingInputSummary(rawInput)
      ? rawInput
      : undefined;
    const pendingInput = observedInput !== undefined ? observedInput : existing?.pendingInput;
    const nextRecord: LiveSessionRecord = {
      id: session.id,
      directory: sessionDirectory,
      parentId: session.parentId ?? null,
      title: session.title ?? '',
      archived: isArchived,
      ...(isArchived && typeof session.timeArchived === 'number' && Number.isFinite(session.timeArchived)
        ? { archivedAt: session.timeArchived }
        : {}),
      createdAt: session.createdAt,
      // Recency is last-prompt. A later list must not overwrite a prompt stamp.
      updatedAt: existing ? existing.updatedAt : listedUpdatedAt,
      ...(typeof item.preview === 'string' ? { preview: item.preview } : {}),
      // An omitted count is unknown, never empty: a lighter listing that
      // omits it must not erase a previously observed count, or a fresh
      // extension-command session flaps between "Awaiting first prompt"
      // and the untitled fallback across surfaces.
      ...(typeof session.messageCount === 'number'
        ? { messageCount: session.messageCount }
        : existing?.messageCount !== undefined ? { messageCount: existing.messageCount } : {}),
      ...(session.sandboxed === true ? { sandboxed: true as const } : {}),
      ...(session.pendingSwitch?.to === 'nono' || session.pendingSwitch?.to === 'off'
        ? { pendingSwitch: existing?.pendingSwitch?.to === session.pendingSwitch.to ? existing.pendingSwitch : { to: session.pendingSwitch.to } }
        : {}),
      lifecycle,
      ...(retry ? { retry } : {}),
      ...(pendingInput !== undefined ? { pendingInput } : {}),
      // A listing carries no title-generation state, so an in-flight
      // generation survives the list it races rather than being cleared by it.
      ...(existing?.titleGenerating ? { titleGenerating: true as const } : {}),
      hydrated: existing?.hydrated ?? false,
    };
    if (existing && recordsStructurallyEqual(existing, nextRecord)) {
      nextIds.push(session.id);
      continue;
    }
    if (!nextById) {
      nextById = new Map(state.byId);
      nextByDirectory = new Map(state.byDirectory);
    }
    nextById.set(session.id, nextRecord);
    nextIds.push(session.id);
  }

  const prior = state.byDirectory.get(normalized) ?? [];
  const priorIdsForDirectory = prior;
  // Detect a real membership change for this directory.
  const membershipChanged =
    priorIdsForDirectory.length !== nextIds.length
    || priorIdsForDirectory.some((id, index) => id !== nextIds[index]);
  if (!nextById && !membershipChanged) {
    // No record touched and membership unchanged — but a successful list
    // also flips the directory status from `'loading'`/`'failed'` to `'ready'`.
    if (state.listStatusByDirectory.get(normalized) !== 'ready') {
      const nextStatus = new Map(state.listStatusByDirectory);
      nextStatus.set(normalized, 'ready');
      return { ...state, listStatusByDirectory: nextStatus };
    }
    return state;
  }

  if (!nextById) nextById = new Map(state.byId);
  if (!nextByDirectory) nextByDirectory = new Map(state.byDirectory);

  // Replace the directory's membership, removing rows that are no longer listed.
  replaceDirectoryMembership(nextById, nextByDirectory, normalized, nextIds);

  let nextListStatus: Map<string, DirectoryListStatus> | null = null;
  if (state.listStatusByDirectory.get(normalized) !== 'ready') {
    nextListStatus = new Map(state.listStatusByDirectory);
    nextListStatus.set(normalized, 'ready');
  }

  return {
    byId: nextById,
    byDirectory: nextByDirectory,
    listStatusByDirectory: nextListStatus ?? state.listStatusByDirectory,
  };
};

/**
 * Mark a directory as loading. Returns the input unchanged if the catalog
 * was already in `'loading'` (or already `'ready'` — we don't downgrade
 * ready to loading on a duplicate trigger). Used by `refreshDirectoryCatalog`
 * so concurrent triggers don't churn listeners.
 */
export const markDirectoryLoading = (
  state: PiSessionCatalogState,
  directory: string,
): PiSessionCatalogState => {
  const normalized = normalizedDirectory(directory);
  const current = state.listStatusByDirectory.get(normalized);
  if (current === 'loading' || current === 'ready') return state;
  const next = new Map(state.listStatusByDirectory);
  next.set(normalized, 'loading');
  return { ...state, listStatusByDirectory: next };
};

/**
 * Mark a directory as failed. Existing catalog rows for that directory are
 * preserved — failure is not empty success. Returns the input unchanged if
 * the catalog was already in `'failed'`.
 */
export const markDirectoryFailed = (
  state: PiSessionCatalogState,
  directory: string,
): PiSessionCatalogState => {
  const normalized = normalizedDirectory(directory);
  const current = state.listStatusByDirectory.get(normalized);
  if (current === 'failed') return state;
  const next = new Map(state.listStatusByDirectory);
  next.set(normalized, 'failed');
  return { ...state, listStatusByDirectory: next };
};

/**
 * Update a single row's lifecycle. Returns the input unchanged if the
 * record is absent or already at the requested lifecycle (per narrow
 * no-op detection — a busy → busy event cannot rebuild subscribers).
 */
export const applyLifecycleChange = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  lifecycle: LiveSessionLifecycle,
  retry?: PiRetryInfo,
): PiSessionCatalogState => {
  const existing = state.byId.get(sessionId);
  if (!existing) return state;
  const nextRetry = lifecycle === 'retry' ? retry : undefined;
  if (existing.lifecycle === lifecycle && existing.retry === nextRetry) return state;
  const nextById = new Map(state.byId);
  nextById.set(sessionId, { ...existing, lifecycle, retry: nextRetry });
  return { ...state, byId: nextById };
};

/**
 * Mirror the reducer's `lastAccess` / hydrate lifecycle into the catalog row.
 * Reference-stable when nothing changes; mirrors `applyLifecycleChange`'s
 * no-op rule for the `hydrated` flag.
 */
export const applyHydratedChange = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  hydrated: boolean,
): PiSessionCatalogState => {
  const existing = state.byId.get(sessionId);
  if (!existing) return state;
  if (existing.hydrated === hydrated) return state;
  const nextById = new Map(state.byId);
  nextById.set(sessionId, { ...existing, hydrated });
  return { ...state, byId: nextById };
};

/**
 * Update a single row's title and `updatedAt`. Returns the input unchanged
 * when both fields already match.
 */
export const applyTitleChange = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  title: string,
  updatedAt: number,
): PiSessionCatalogState => {
  const existing = state.byId.get(sessionId);
  if (!existing) return state;
  if (existing.title === title && existing.updatedAt === updatedAt) return state;
  const nextById = new Map(state.byId);
  nextById.set(sessionId, { ...existing, title, updatedAt });
  return { ...state, byId: nextById };
};

/**
 * Record or clear that the daemon is writing this session's title right now.
 * Event-driven and never recency-bearing: it must not bump `updatedAt`, or the
 * sidebar would reorder when a generation starts. Reference-stable when the
 * flag already holds the requested value, including clearing an absent one.
 */
export const applyTitleGenerating = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  generating: boolean,
): PiSessionCatalogState => {
  const existing = state.byId.get(sessionId);
  if (!existing) return state;
  if (Boolean(existing.titleGenerating) === generating) return state;
  const nextById = new Map(state.byId);
  if (generating) {
    nextById.set(sessionId, { ...existing, titleGenerating: true });
  } else {
    const rest = { ...existing };
    delete rest.titleGenerating;
    nextById.set(sessionId, rest);
  }
  return { ...state, byId: nextById };
};

/**
 * Last-prompt recency. Only the send path should call this — lifecycle and
 * snapshot events must not bump `updatedAt` or the sidebar would reorder
 * mid-turn and on session switch.
 */
export const touchRecordUpdatedAt = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  updatedAt: number,
  stub?: { directory: string; lifecycle: LiveSessionLifecycle },
): PiSessionCatalogState => {
  const existing = state.byId.get(sessionId);
  if (!existing) {
    if (!stub) return state;
    const withStub = upsertStubRecord(state, sessionId, stub.directory, stub.lifecycle, updatedAt);
    const stubRow = withStub.byId.get(sessionId);
    if (!stubRow || stubRow.updatedAt === updatedAt) return withStub;
    const nextById = new Map(withStub.byId);
    nextById.set(sessionId, { ...stubRow, updatedAt });
    return { ...withStub, byId: nextById };
  }
  if (existing.updatedAt >= updatedAt && existing.lifecycle === (stub?.lifecycle ?? existing.lifecycle)) {
    return state;
  }
  const nextById = new Map(state.byId);
  nextById.set(sessionId, {
    ...existing,
    updatedAt: Math.max(existing.updatedAt, updatedAt),
    ...(stub?.lifecycle ? { lifecycle: stub.lifecycle } : {}),
  });
  return { ...state, byId: nextById };
};

/**
 * Update a single row's `archived` flag. Does not move the row between the
 * active and archived categories — that is the consumer's responsibility
 * (the reducer does the same: archive flips a flag, the sidebar filters).
 * Archiving sets `archivedAt` to the given time; without one an archived
 * row keeps its time and a newly archived row has none (unknown, so
 * auto-delete leaves it until a listing brings the server's). Unarchiving
 * clears it. Archive state is not activity: `updatedAt` (last-prompt
 * recency, which Timeline and the session order read) is never touched.
 */
export const applyArchiveChange = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  archived: boolean,
  archivedAt?: number,
): PiSessionCatalogState => {
  const existing = state.byId.get(sessionId);
  if (!existing) return state;
  const nextArchivedAt = !archived
    ? undefined
    : archivedAt ?? (existing.archived ? existing.archivedAt : undefined);
  if (existing.archived === archived && existing.archivedAt === nextArchivedAt) return state;
  const nextRecord: LiveSessionRecord = { ...existing, archived };
  if (nextArchivedAt === undefined) delete nextRecord.archivedAt;
  else nextRecord.archivedAt = nextArchivedAt;
  const nextById = new Map(state.byId);
  nextById.set(sessionId, nextRecord);
  return { ...state, byId: nextById };
};

/**
 * Adopt one pending-input observation (`session.input` event, `session.snapshot`
 * `inputState`, or session detail `inputState`) into a catalog row. An
 * unknown session id inserts a stub row via `upsertStubRecord` (idle
 * lifecycle — the badge rides `pendingInput`, not lifecycle) so the session
 * shows up before its directory is listed. Reference-stable when the value
 * is unchanged. Ordering is the caller's job: pass an `accept` gate that
 * rejects sequences older than the newest accepted observation for the
 * session, mirroring `acceptLiveObservation`.
 */
export const applyPendingInputObservation = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  directory: string,
  pending: PiPendingInputSummary | null,
  sequence: number,
  accept?: (sessionId: PiSessionId, sequence: number) => boolean,
): PiSessionCatalogState => {
  if (accept && !accept(sessionId, sequence)) return state;
  // Malformed summaries are unknown (never empty): keep the current value.
  if (pending !== null && !isValidPendingInputSummary(pending)) return state;
  const existing = state.byId.get(sessionId);
  if (existing) {
    if (pendingInputEqual(existing.pendingInput, pending)) return state;
    const nextById = new Map(state.byId);
    nextById.set(sessionId, { ...existing, pendingInput: pending });
    return { ...state, byId: nextById };
  }
  // Authoritative empty for an unknown session materializes nothing: there
  // is no badge to show and the directory list will seed the row itself.
  if (pending === null) return state;
  const stubbed = upsertStubRecord(state, sessionId, directory, 'idle');
  const stub = stubbed.byId.get(sessionId);
  if (!stub || pendingInputEqual(stub.pendingInput, pending)) return stubbed;
  const nextById = new Map(stubbed.byId);
  nextById.set(sessionId, { ...stub, pendingInput: pending });
  return { ...stubbed, byId: nextById };
};

/**
 * Commit a `GET /api/pi/sessions/pending-input` response. For each entry
 * set pending (gated by its daemon's `sequence`); for catalog rows NOT in
 * the response whose current `pendingInput` is non-null and whose accepted
 * sequence the response covers, set `null`. Rows whose value is unknown
 * (`undefined`) stay unknown — absence from one response is not proof of
 * emptiness for a row we never observed. Entries for sessions outside the
 * catalog insert stub rows so the badge can show before the directory is
 * listed. An `incomplete` response (a session daemon failed to answer) sets
 * its entries and clears nothing.
 *
 * Each daemon numbers its own stream. Main-daemon entries (no `stream`) use
 * the top-level `sequence`/`streamEpoch` and are skipped when that epoch
 * differs from the established one. A project daemon's entries carry its
 * `stream` id and use `streams[stream]`, checked by
 * `acceptProjectStreamEpoch` (without it they are skipped). A row is
 * cleared by absence only when the daemon that numbers it (`streamOf`)
 * answered under a current epoch.
 */
export const applyPendingInputListToCatalog = (
  state: PiSessionCatalogState,
  response: {
    sessions: ReadonlyArray<{ sessionId: PiSessionId; directory: string; pending: PiPendingInputSummary; stream?: string }>;
    sequence?: number;
    streamEpoch?: string;
    streams?: Readonly<Record<string, { sequence: number; streamEpoch?: string }>>;
    incomplete?: true;
  },
  options?: {
    /** Per-session ordering gate; mirrors the list `live` gate. `stream`
     *  is the project daemon stream id, undefined for the main daemon. */
    acceptPendingInputObservation?: (sessionId: PiSessionId, sequence: number, stream: string | undefined) => boolean;
    /** Established main stream epoch. Main entries from another epoch are
     *  skipped — their sequence space is unrelated. `null` accepts any
     *  (pre-epoch daemon). */
    streamEpoch?: string | null;
    /** Whether a project stream's epoch is current. */
    acceptProjectStreamEpoch?: (stream: string, epoch: string) => boolean;
    /** Project stream that numbers a session's live state, undefined for
     *  the main daemon. Absent: every row is the main daemon's. */
    streamOf?: (sessionId: PiSessionId) => string | undefined;
  },
): PiSessionCatalogState => {
  const established = options?.streamEpoch ?? null;
  const mainSequence = (() => {
    const sequence = response.sequence;
    if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0) return undefined;
    if (established !== null && (typeof response.streamEpoch !== 'string' || response.streamEpoch !== established)) return undefined;
    return sequence;
  })();
  const projectSequences = new Map<string, number | undefined>();
  const sequenceFor = (stream: string | undefined): number | undefined => {
    if (stream === undefined) return mainSequence;
    if (projectSequences.has(stream)) return projectSequences.get(stream);
    const position = response.streams && Object.prototype.hasOwnProperty.call(response.streams, stream)
      ? response.streams[stream]
      : undefined;
    const valid = position
      && Number.isSafeInteger(position.sequence)
      && position.sequence >= 0
      && typeof position.streamEpoch === 'string'
      && position.streamEpoch.length > 0
      && options?.acceptProjectStreamEpoch?.(stream, position.streamEpoch) === true;
    const sequence = valid ? position.sequence : undefined;
    projectSequences.set(stream, sequence);
    return sequence;
  };
  const accept = options?.acceptPendingInputObservation ?? (() => true);
  const seen = new Set<PiSessionId>();
  let next = state;
  for (const entry of response.sessions) {
    if (!entry || typeof entry.sessionId !== 'string' || entry.sessionId.length === 0) continue;
    if (typeof entry.directory !== 'string' || entry.directory.length === 0) continue;
    if (seen.has(entry.sessionId)) continue;
    seen.add(entry.sessionId);
    // A malformed summary is unknown, never empty: it blocks the
    // absence-clear below but changes nothing on its own row.
    if (!isValidPendingInputSummary(entry.pending)) continue;
    const stream = typeof entry.stream === 'string' && entry.stream.length > 0 ? entry.stream : undefined;
    const sequence = sequenceFor(stream);
    if (sequence === undefined) continue;
    if (!accept(entry.sessionId, sequence, stream)) continue;
    next = applyPendingInputObservation(next, entry.sessionId, entry.directory, entry.pending, sequence);
  }
  // A list some daemon failed to answer proves nothing by absence.
  if (response.incomplete === true) return next;
  for (const [id, record] of next.byId) {
    if (seen.has(id)) continue;
    // `null` is already authoritatively empty and `undefined` is unknown —
    // only a non-null (pending) row can be cleared by absence.
    if (record.pendingInput == null) continue;
    const stream = options?.streamOf?.(id);
    const sequence = sequenceFor(stream);
    if (sequence === undefined) continue;
    if (!accept(id, sequence, stream)) continue;
    next = applyPendingInputObservation(next, id, record.directory, null, sequence);
  }
  return next;
};

/**
 * Reset every row's `pendingInput` to unknown. Runs on a verified
 * stream-epoch change (daemon restart): the new daemon's sequence space is
 * unrelated, so per-session markers are dropped by the caller and every
 * row returns to unknown until the recovery re-fetch re-establishes it.
 */
export const resetCatalogPendingInput = (
  state: PiSessionCatalogState,
): PiSessionCatalogState => {
  let nextById: Map<PiSessionId, LiveSessionRecord> | null = null;
  for (const [id, record] of state.byId) {
    if (record.pendingInput === undefined) continue;
    if (!nextById) nextById = new Map(state.byId);
    nextById.set(id, { ...record, pendingInput: undefined });
  }
  if (!nextById) return state;
  return { ...state, byId: nextById };
};

/** One session that is waiting for the user, for badge/switcher surfaces. */
export interface SessionNeedingInput {
  sessionId: PiSessionId;
  directory: string;
  pending: PiPendingInputSummary;
}

export const EMPTY_SESSIONS_NEEDING_INPUT: ReadonlyArray<SessionNeedingInput> = [];

/**
 * Every catalog row with a non-null `pendingInput`, sorted by
 * `pending.since` ascending (oldest waiter first). Null and unknown rows
 * are excluded. Pure derivation for hooks and imperative readers; the hook
 * keeps the reference stable via `sessionsNeedingInputEqual`.
 */
export const selectSessionsNeedingInput = (
  catalog: PiSessionCatalogState,
): SessionNeedingInput[] => {
  const result: SessionNeedingInput[] = [];
  for (const record of catalog.byId.values()) {
    if (record.pendingInput == null) continue;
    result.push({ sessionId: record.id, directory: record.directory, pending: record.pendingInput });
  }
  if (result.length === 0) return EMPTY_SESSIONS_NEEDING_INPUT as SessionNeedingInput[];
  result.sort((left, right) => (
    left.pending.since - right.pending.since
    || (left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0)
  ));
  return result;
};

/** Element-wise equality for `selectSessionsNeedingInput` results. */
export const sessionsNeedingInputEqual = (
  left: ReadonlyArray<SessionNeedingInput>,
  right: ReadonlyArray<SessionNeedingInput>,
): boolean => {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a.sessionId !== b.sessionId || a.directory !== b.directory) return false;
    if (!pendingInputEqual(a.pending, b.pending)) return false;
  }
  return true;
};

/**
 * Insert or update a full catalog record. Used by `create()` to seed the
 * row before the daemon returns; also used by event handlers that carry a
 * complete session payload (e.g. `session.updated`).
 */
export const upsertRecord = (
  state: PiSessionCatalogState,
  record: LiveSessionRecord,
): PiSessionCatalogState => {
  const existing = state.byId.get(record.id);
  if (existing && recordsStructurallyEqual(existing, record)) return state;
  const nextById = new Map(state.byId);
  nextById.set(record.id, record);

  // Maintain byDirectory membership. If the record's directory already has
  // membership, replace any old position with the new one at the front (so
  // a freshly created session surfaces at the top of the directory list).
  const directoryIds = state.byDirectory.get(record.directory);
  if (directoryIds) {
    const filtered = directoryIds.filter((id) => id !== record.id);
    const nextByDirectory = new Map(state.byDirectory);
    nextByDirectory.set(record.directory, [record.id, ...filtered]);
    return { ...state, byId: nextById, byDirectory: nextByDirectory };
  }
  // First time we see this directory's membership.
  const nextByDirectory = new Map(state.byDirectory);
  nextByDirectory.set(record.directory, [record.id]);
  return { ...state, byId: nextById, byDirectory: nextByDirectory };
};

/**
 * Remove a record entirely. Used by `remove()` (after the daemon confirms
 * the deletion) and by event handlers that observe `session.deleted`.
 * Returns the input unchanged when the record was not present.
 */
export const removeRecord = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
): PiSessionCatalogState => {
  const existing = state.byId.get(sessionId);
  if (!existing) return state;
  const nextById = new Map(state.byId);
  nextById.delete(sessionId);
  const directoryIds = state.byDirectory.get(existing.directory);
  let nextByDirectory: Map<string, readonly PiSessionId[]> | null = null;
  if (directoryIds) {
    const filtered = directoryIds.filter((id) => id !== sessionId);
    nextByDirectory = new Map(state.byDirectory);
    if (filtered.length === 0) {
      nextByDirectory.delete(existing.directory);
    } else {
      nextByDirectory.set(existing.directory, filtered);
    }
  }
  return {
    byId: nextById,
    byDirectory: nextByDirectory ?? state.byDirectory,
    listStatusByDirectory: state.listStatusByDirectory,
  };
};

/**
 * Map a catalog record to the UI `Session` shape that sidebar / header /
 * mobile lists consume. Catalog rows carry the same fields the listing
 * API returns, so this stays a thin structural mapping. The global
 * sessions store calls through to this helper until that store retires.
 */
const uiSessionByRecord = new WeakMap<LiveSessionRecord, Session>();

export const liveSessionRecordToUiSession = (record: LiveSessionRecord): Session => {
  const cached = uiSessionByRecord.get(record);
  if (cached) return cached;
  const session: Session = {
    id: record.id,
    directory: record.directory,
    parentID: record.parentId,
    title: record.title,
    ...(typeof record.messageCount === 'number' ? { messageCount: record.messageCount } : {}),
    time: {
      created: record.createdAt,
      updated: record.updatedAt,
      // The archive time when known (Archive view and shelf sort by it);
      // otherwise last activity, so an archived row still reads as archived.
      ...(record.archived ? { archived: record.archivedAt ?? record.updatedAt } : {}),
    },
  };
  uiSessionByRecord.set(record, session);
  return session;
};

export const EMPTY_UI_SESSIONS: Session[] = [];

export const uiSessionListEqual = (left: readonly Session[], right: readonly Session[]): boolean => {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
};

export const listUiSessionsFromCatalog = (
  catalog: PiSessionCatalogState,
  options?: { archived?: boolean; directory?: string | null },
): Session[] => {
  const archived = options?.archived ?? false;
  // Omitted or `undefined` directory = runtime-wide catalog. The React hook
  // always passes `{ archived, directory }`, so `undefined` must not be
  // treated as an empty focused slice. Only `null` / `''` mean "no
  // focused directory; show nothing."
  const directory = options?.directory;
  let ids: readonly string[];
  if (typeof directory === 'string' && directory.length > 0) {
    const normalized = normalizedDirectory(directory);
    const base = catalog.byDirectory.get(normalized) ?? [];
    const globalDirs = getGlobalSessionDirectories();
    if (!globalDirs.includes(normalized)) {
      ids = base;
    } else {
      const globalIds: string[] = [];
      const seen = new Set<string>(base);
      for (const globalDirectory of globalDirs) {
        if (globalDirectory === normalized) continue;
        const aliasIds = catalog.byDirectory.get(globalDirectory);
        if (!aliasIds) continue;
        for (const id of aliasIds) {
          if (seen.has(id)) continue;
          seen.add(id);
          globalIds.push(id);
        }
      }
      ids = globalIds.length > 0 ? [...base, ...globalIds] : base;
    }
  } else if (directory === null || directory === '') {
    return EMPTY_UI_SESSIONS;
  } else {
    ids = [...catalog.byId.keys()];
  }
  const sessions: Session[] = [];
  for (const id of ids) {
    const record = catalog.byId.get(id);
    if (!record) continue;
    if (Boolean(record.archived) !== archived) continue;
    sessions.push(liveSessionRecordToUiSession(record));
  }
  return sessions.length === 0 ? EMPTY_UI_SESSIONS : sessions;
};

export const listLiveSessionRecordsFromCatalog = (
  catalog: PiSessionCatalogState,
): LiveSessionRecord[] => {
  const records: LiveSessionRecord[] = [];
  for (const record of catalog.byId.values()) {
    if (record.lifecycle === 'busy' || record.lifecycle === 'retry') records.push(record);
  }
  return records;
};

export const catalogLiveSessionIdsKey = (catalog: PiSessionCatalogState): string => {
  const ids: string[] = [];
  for (const record of catalog.byId.values()) {
    if (record.lifecycle === 'busy' || record.lifecycle === 'retry') ids.push(record.id);
  }
  ids.sort();
  return ids.join('|');
};

// ---------------------------------------------------------------------------
// List/mutation reconciliation — owned by the PiSessionStore catalog.
// ---------------------------------------------------------------------------

/**
 * Reconcile a stale-prone directory listing against catalog mutations that
 * committed after the listing started.
 *
 * `baseline` is the catalog captured synchronously when the list operation
 * started (held in the operation's closure, so its lifetime is exactly the
 * RPC duration — no unbounded tombstone history). `current` is the catalog
 * at commit time, which already includes every rename/archive/remove/create
 * /detail-upsert/stream-event mutation that landed while the RPC was in
 * flight. `tombstones` carries removal ids for rows that were already
 * absent at both snapshots (a `remove()` of an unlisted row is a no-op
 * locally, so the baseline comparison alone cannot see it). Tombstones live
 * only while at least one list is in flight and are cleared when the last
 * list settles; a delete confirmed before any list started is not an
 * in-flight contract (stale server echoes rely on authoritative
 * disappearance for unmutated rows, never on unbounded history).
 *
 * Per-session rules, never whole-response rejection (one failed or stale
 * entity must not erase unrelated complete entities):
 *
 * - Existing rows that still belong to `directory` use a field-sensitive
 *   overlay. Only `title`/`archived` values actually changed since `baseline`
 *   are preserved from `current`; all other listing fields come from the
 *   fresh payload. Live `lifecycle`/`retry`/`hydrated`/`updatedAt` are
 *   preserved via `applyDirectoryListToCatalog`'s normal merge, so a busy
 *   event during the list cannot freeze stale title/archive while a true
 *   local rename/archive newer than the list start survives. Listing-only
 *   fields (`preview`/`parentId`/`createdAt`) take the listing's
 *   authoritative values when present; an omitted `messageCount` is unknown
 *   and preserves the current value instead of clearing it. Added rows that the stale listing already
 *   contains are left to `applyDirectoryListToCatalog` (it preserves a
 *   stub's busy lifecycle while taking the listing's authoritative title),
 *   so a pre-list busy stub is never frozen with an empty title.
 * - A row deleted after the listing started (baseline had it, current does
 *   not, or its id is in `tombstones`) is filtered out of the stale listing
 *   so the response cannot resurrect it.
 * - A row that moved out of `directory` after the listing started (current
 *   directory differs) is filtered out of this directory's stale listing;
 *   the owning directory's row survives via the `ownedElsewhere` rule.
 * - Unmutated rows trust the listing, including authoritative disappearance
 *   (present in baseline, unchanged locally, omitted from a complete
 *   snapshot).
 * - Omitted mutated rows are retained as current known proof, distinguished
 *   by cause: locally mutated metadata (`title`/`archived` changed) or a
 *   newly added row survives because the mutation is newer than the stale
 *   listing; a live-only change (`lifecycle`/`retry`/`hydrated`/`updatedAt`)
 *   survives because live activity observed after the list started proves
 *   the row still exists on the connected runtime.
 */
export const applyDirectoryListWithReconciliation = (
  baseline: PiSessionCatalogState,
  current: PiSessionCatalogState,
  directory: string,
  items: readonly PiSessionListItem[],
  now: number,
  tombstones?: ReadonlySet<string>,
  options?: DirectoryListLiveOptions,
): PiSessionCatalogState => {
  const normalized = normalizedDirectory(directory);
  // Validate + filter the fresh payload to this directory first, preserving
  // order and dropping cross-directory leakage (same guard as the plain apply).
  const freshIdsOrdered: PiSessionId[] = [];
  const freshItemsForDir: PiSessionListItem[] = [];
  const freshSeen = new Set<PiSessionId>();
  for (const item of items) {
    const session = item?.session;
    if (!session?.id || !session.directory) continue;
    if (normalizedDirectory(session.directory) !== normalized) continue;
    if (freshSeen.has(session.id)) continue;
    freshSeen.add(session.id);
    freshIdsOrdered.push(session.id);
    freshItemsForDir.push(item);
  }
  const freshSet = new Set(freshIdsOrdered);
  const baselineMem = baseline.byDirectory.get(normalized) ?? [];
  const currentMem = current.byDirectory.get(normalized) ?? [];
  const baselineSet = new Set(baselineMem);
  // Rows deleted after the list started: baseline membership had them, the
  // current catalog has no row at all. Filtered so a stale listing cannot
  // resurrect them.
  const deletedViaSnapshot = new Set<PiSessionId>();
  for (const id of baselineSet) {
    if (!current.byId.has(id)) deletedViaSnapshot.add(id);
  }
  // Per-session mutation scan, scoped to ids relevant to this directory
  // (baseline/current membership or the fresh payload). O(dir + fresh), never
  // a full-catalog scan — listings are low-frequency but directories can hold
  // hundreds of rows. No extra registry: compare `baseline` vs `current`
  // field-by-field for the two locally mutated metadata fields
  // (`title`/`archived`); live fields (`lifecycle`/`retry`/`hydrated`/
  // `updatedAt`) ride the normal merge below.
  const addedOmitted = new Map<PiSessionId, LiveSessionRecord>();
  const omittedMetadata = new Map<PiSessionId, LiveSessionRecord>();
  const omittedLive = new Map<PiSessionId, LiveSessionRecord>();
  const overlayPresent = new Map<PiSessionId, { rec: LiveSessionRecord; titleChanged: boolean; archivedChanged: boolean }>();
  const movedOutIds = new Set<PiSessionId>();
  const relevant = new Set<PiSessionId>();
  for (const id of baselineMem) relevant.add(id);
  for (const id of currentMem) relevant.add(id);
  for (const id of freshIdsOrdered) relevant.add(id);
  for (const id of relevant) {
    const currentRec = current.byId.get(id);
    if (!currentRec) continue; // deleted — handled above / via tombstones.
    const baselineRec = baseline.byId.get(id);
    if (baselineRec === currentRec) continue; // unmutated — trust the listing.
    if (currentRec.directory !== normalized) {
      // Moved out of this directory after the list started (or a stale dual
      // membership entry). Exclude the stale listing row; the owning
      // directory keeps the current row via `ownedElsewhere`.
      if (baselineRec && (baselineRec.directory === normalized || baselineSet.has(id) || freshSet.has(id))) {
        movedOutIds.add(id);
      }
      continue;
    }
    if (!baselineRec) {
      // Added during the list. When the stale listing already contains the id
      // (pre-list busy/detail stub), leave it to the plain apply so the
      // listing's authoritative title wins while the stub's busy lifecycle is
      // preserved. Only rows the stale listing omits (true creates / moves-in
      // / remote stubs) need explicit preservation.
      if (freshSet.has(id)) continue;
      addedOmitted.set(id, currentRec);
      continue;
    }
    // Existing row that still belongs here: field-sensitive. Preserve only
    // metadata actually changed since baseline; live fields are already
    // preserved by the normal merge and listing-only fields always take the
    // listing. A lifecycle/hydration-only change must not freeze old title.
    const titleChanged = currentRec.title !== baselineRec.title;
    const archivedChanged = currentRec.archived !== baselineRec.archived;
    if (freshSet.has(id)) {
      if (titleChanged || archivedChanged) {
        overlayPresent.set(id, { rec: currentRec, titleChanged, archivedChanged });
      }
      // Live-only: trust the listing's title/archive, keep current live via merge.
      continue;
    }
    if (titleChanged || archivedChanged) {
      omittedMetadata.set(id, currentRec);
    } else {
      // Live-only but omitted: live observed after list start proves existence.
      omittedLive.set(id, currentRec);
    }
  }
  const filteredItems = freshItemsForDir.filter((item) => {
    const id = item.session.id;
    if (deletedViaSnapshot.has(id)) return false;
    if (tombstones?.has(id)) return false;
    if (movedOutIds.has(id)) return false;
    return true;
  });
  const intermediate = applyDirectoryListToCatalog(current, normalized, filteredItems, now, options);
  let nextById: Map<PiSessionId, LiveSessionRecord> | null = null;
  // Field-sensitive overlay for present rows: only changed title/archive win.
  // Live lifecycle/retry/hydrated/updatedAt already ride the normal merge.
  for (const [id, info] of overlayPresent) {
    const intermediateRec = intermediate.byId.get(id);
    if (!intermediateRec) {
      // Filtered via tombstone (remove-then-recreate same id): the stale
      // listing row is gone, so retain the recreated current row below.
      omittedMetadata.set(id, info.rec);
      continue;
    }
    const nextTitle = info.titleChanged ? info.rec.title : intermediateRec.title;
    const nextArchived = info.archivedChanged ? info.rec.archived : intermediateRec.archived;
    if (intermediateRec.title !== nextTitle || intermediateRec.archived !== nextArchived) {
      if (!nextById) nextById = new Map(intermediate.byId);
      const nextArchivedAt = info.archivedChanged ? info.rec.archivedAt : intermediateRec.archivedAt;
      const nextRecord: LiveSessionRecord = { ...intermediateRec, title: nextTitle, archived: nextArchived };
      if (nextArchived && nextArchivedAt !== undefined) nextRecord.archivedAt = nextArchivedAt;
      else delete nextRecord.archivedAt;
      nextById.set(id, nextRecord);
    }
  }
  if (addedOmitted.size === 0 && omittedMetadata.size === 0 && omittedLive.size === 0 && !nextById) return intermediate;
  const effectiveById = nextById ?? intermediate.byId;
  const intermediateMem = intermediate.byDirectory.get(normalized) ?? [];
  const intermediateSet = new Set(intermediateMem);
  // Rows the stale listing omitted but still owned: re-insert in
  // current-membership order (new creates surface at the front, matching
  // `upsertRecord`), ahead of the listing's authoritative order. Metadata-
  // mutated, newly added, and live-only rows all retain existence — the
  // first two because the mutation is newer than the stale listing, the last
  // because live observed after list start proves the row still exists.
  const preservedForReinsert = new Map<PiSessionId, LiveSessionRecord>([
    ...addedOmitted,
    ...omittedMetadata,
    ...omittedLive,
  ]);
  const toReinsert: PiSessionId[] = [];
  for (const id of currentMem) {
    if (preservedForReinsert.has(id) && !intermediateSet.has(id)) toReinsert.push(id);
  }
  let nextByDirectory: Map<string, readonly PiSessionId[]> | null = null;
  if (toReinsert.length > 0) {
    nextByDirectory = new Map(intermediate.byDirectory);
    nextByDirectory.set(normalized, [...toReinsert, ...intermediateMem]);
    if (!nextById) nextById = new Map(effectiveById);
    for (const id of toReinsert) {
      const rec = preservedForReinsert.get(id);
      if (rec) nextById.set(id, rec);
    }
  }
  if (!nextById && !nextByDirectory) return intermediate;
  return {
    byId: nextById ?? intermediate.byId,
    byDirectory: nextByDirectory ?? intermediate.byDirectory,
    listStatusByDirectory: intermediate.listStatusByDirectory,
  };
};

// ---------------------------------------------------------------------------
// Concurrency-2 directory refresh scheduler
// ---------------------------------------------------------------------------

/**
 * Maximum number of in-flight per-directory refreshes. Owned by the catalog
 * (`DIRECTORY_SESSION_REFRESH_CONCURRENCY = 2`); `PiSessionStore` is the
 * single mutation authority that holds slots through this helper.
 */
const DIRECTORY_REFRESH_CONCURRENCY = 2;

let activeRefreshSlots = 0;
const refreshWaiters: Array<() => void> = [];

/**
 * Run `task` once a scheduler slot is free, with at most
 * `DIRECTORY_REFRESH_CONCURRENCY` tasks in flight at any moment. Multiple
 * callers awaiting a slot are served in FIFO order. Errors propagate to the
 * caller; the slot is released either way.
 */
export const withDirectoryRefreshSlot = async <T>(task: () => Promise<T>): Promise<T> => {
  if (activeRefreshSlots >= DIRECTORY_REFRESH_CONCURRENCY) {
    await new Promise<void>((resolve) => refreshWaiters.push(resolve));
  } else {
    activeRefreshSlots += 1;
  }
  try {
    return await task();
  } finally {
    const next = refreshWaiters.shift();
    if (next) next();
    else activeRefreshSlots = Math.max(0, activeRefreshSlots - 1);
  }
};

/** Run many directory refresh tasks with at most two in flight. The
 *  `withDirectoryRefreshSlot` limiter is the single concurrency cap; the
 *  scheduler inside `mapWithConcurrency` would create a *nested* cap that
 *  could deadlock once the catalog owner also takes slots internally.
 *  Keep this single-limiter rule documented at every call site. */
export const mapDirectoriesWithRefreshSlot = <T, R>(
  directories: readonly T[],
  mapper: (value: T) => Promise<R>,
): Promise<R[]> => mapWithConcurrency(
  [...directories],
  DIRECTORY_REFRESH_CONCURRENCY,
  async (directory) => mapper(directory),
);

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Reset the module-level scheduler. Tests call this between cases. */
export const __resetDirectoryRefreshSchedulerForTests = (): void => {
  activeRefreshSlots = 0;
  refreshWaiters.length = 0;
};