/**
 * Session catalog: metadata for every Pi session the connected server knows,
 * keyed by id with an ordered list of ids per folder. It is the source of
 * truth for whether a session is busy, what it is called and when it was last
 * used. Transcripts live in the reducer, which keeps only recent ones.
 *
 * Every function here is pure. It returns the same state when nothing changed
 * and keeps the reference of every row and folder it did not touch, so an
 * event for one session never renders another session's row.
 */

import { normalizePath } from '@/lib/pathNormalization';
import type { Session } from '@/lib/chat/types';
import type { PiPendingInputListResponse, PiPendingInputSummary, PiSessionListItem } from '@/lib/pi/protocol';
import { isValidPendingInputSummary } from '@/lib/pi/protocol';
import type { PiRetryInfo, PiSession, PiSessionId, PiSessionPendingSwitch } from '@/lib/pi/types';
import { getGlobalSessionDirectories } from './global-session-directory';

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

const normalizedDirectory = (directory: string): string => normalizePath(directory) ?? directory;

const sameValue = (left: unknown, right: unknown): boolean => {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  return sameFields(left, right);
};

/** Shallow equality in which a missing field equals `undefined`. */
const sameFields = (left: object, right: object): boolean => {
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  for (const key in a) if (!sameValue(a[key], b[key])) return false;
  for (const key in b) if (!(key in a) && b[key] !== undefined) return false;
  return true;
};

/** By value: `null` (nothing pending), a summary, and unknown are all distinct. */
export const pendingInputEqual = sameValue as (
  left: PiPendingInputSummary | null | undefined,
  right: PiPendingInputSummary | null | undefined,
) => boolean;

/** Change one row. The same state comes back when the row is absent or already has the values. */
const patchRow = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  patch: (row: LiveSessionRecord) => Partial<LiveSessionRecord>,
): PiSessionCatalogState => {
  const row = state.byId.get(sessionId);
  if (!row) return state;
  const next = { ...row, ...patch(row) };
  return sameFields(row, next) ? state : { ...state, byId: new Map(state.byId).set(sessionId, next) };
};

/** Insert or replace a row. A new or changed row moves to the top of its folder. */
export const upsertRecord = (
  state: PiSessionCatalogState,
  record: LiveSessionRecord,
): PiSessionCatalogState => {
  const existing = state.byId.get(record.id);
  if (existing && sameFields(existing, record)) return state;
  const others = (state.byDirectory.get(record.directory) ?? []).filter((id) => id !== record.id);
  return {
    ...state,
    byId: new Map(state.byId).set(record.id, record),
    byDirectory: new Map(state.byDirectory).set(record.directory, [record.id, ...others]),
  };
};

/**
 * Insert a row for a session no listing has named yet, so the sidebar can show
 * it as running. The folder's listing fills in the rest and keeps the
 * lifecycle, so a slow list cannot turn a running stub idle.
 */
export const upsertStubRecord = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  directory: string,
  lifecycle: LiveSessionLifecycle,
  now = Date.now(),
): PiSessionCatalogState => state.byId.has(sessionId) ? state : upsertRecord(state, {
  id: sessionId,
  directory: normalizedDirectory(directory),
  parentId: null,
  title: '',
  archived: false,
  createdAt: now,
  updatedAt: now,
  lifecycle,
  hydrated: false,
});

const finite = (value: unknown): number | undefined => (
  typeof value === 'number' && Number.isFinite(value) ? value : undefined
);

/**
 * The row for a session as the server describes it. What only this client's
 * live events know (lifecycle, pending input, a running title generation) is
 * kept from the existing row.
 */
export const recordFromSession = (
  session: PiSession,
  existing: LiveSessionRecord | undefined,
  now = Date.now(),
): LiveSessionRecord => {
  // `timeArchived: 0` marks a restored session, whatever `archived` says.
  const archived = typeof session.timeArchived === 'number' ? session.timeArchived > 0 : Boolean(session.archived);
  const pendingSwitch = session.pendingSwitch?.to;
  return {
    id: session.id,
    directory: normalizedDirectory(session.directory),
    parentId: session.parentId ?? null,
    title: session.title ?? '',
    archived,
    archivedAt: archived ? finite(session.timeArchived) : undefined,
    createdAt: session.createdAt,
    updatedAt: finite(session.updatedAt) ?? now,
    preview: existing?.preview,
    // An omitted count is unknown, never empty: clearing it would flip a
    // session between "Awaiting first prompt" and the untitled fallback.
    messageCount: typeof session.messageCount === 'number' ? session.messageCount : existing?.messageCount,
    sandboxed: session.sandboxed === true ? true : undefined,
    pendingSwitch: pendingSwitch === 'nono' || pendingSwitch === 'off' ? { to: pendingSwitch } : undefined,
    lifecycle: existing?.lifecycle ?? 'idle',
    retry: existing?.retry,
    pendingInput: existing?.pendingInput,
    titleGenerating: existing?.titleGenerating,
    hydrated: existing?.hydrated ?? false,
  };
};

/**
 * Ordering gates for what a listing says about live state. The caller owns
 * event ordering: a gate returns true only when `sequence` (sampled by the
 * daemon in the current stream epoch) is not older than the newest accepted
 * observation for that session. Without a gate the observation is ignored.
 */
export interface DirectoryListLiveOptions {
  acceptLiveObservation?: (sessionId: PiSessionId, sequence: number, item: PiSessionListItem) => boolean;
  acceptPendingInputObservation?: (sessionId: PiSessionId, sequence: number, item: PiSessionListItem) => boolean;
}

const recordFromListItem = (
  item: PiSessionListItem,
  existing: LiveSessionRecord | undefined,
  now: number,
  options: DirectoryListLiveOptions,
): LiveSessionRecord => {
  const { session, live, inputState } = item;
  const row = recordFromSession(session, existing, now);
  // Recency is the last prompt, which this client may know better.
  row.updatedAt = existing?.updatedAt ?? finite(item.updatedAt) ?? row.updatedAt;
  row.preview = typeof item.preview === 'string' ? item.preview : undefined;
  if (live && options.acceptLiveObservation?.(session.id, live.sequence, item)) {
    row.lifecycle = live.lifecycle;
    row.retry = live.lifecycle === 'retry' ? live.retry ?? {} : undefined;
  }
  // A malformed summary is unknown, never empty.
  if (inputState && options.acceptPendingInputObservation?.(session.id, inputState.sequence, item)
    && (inputState.pending === null || isValidPendingInputSummary(inputState.pending))) {
    row.pendingInput = inputState.pending;
  }
  return row;
};

const setListStatus = (
  state: PiSessionCatalogState,
  directory: string,
  status: DirectoryListStatus,
): PiSessionCatalogState => state.listStatusByDirectory.get(directory) === status ? state : {
  ...state,
  listStatusByDirectory: new Map(state.listStatusByDirectory).set(directory, status),
};

/** A folder that was listed before stays `ready` while it is listed again. */
export const markDirectoryLoading = (state: PiSessionCatalogState, directory: string): PiSessionCatalogState => {
  const normalized = normalizedDirectory(directory);
  return state.listStatusByDirectory.get(normalized) === 'ready' ? state : setListStatus(state, normalized, 'loading');
};

/** The folder keeps its rows: a failure is not an empty success. */
export const markDirectoryFailed = (state: PiSessionCatalogState, directory: string): PiSessionCatalogState => (
  setListStatus(state, normalizedDirectory(directory), 'failed')
);

/**
 * Apply one folder's listing, which replaces that folder's membership.
 *
 * `baseline` is the catalog when the request started. A row that differs from
 * it now was changed by an event or an action newer than the listing:
 *
 * - a rename or archive made meanwhile wins over the listed value;
 * - a session deleted meanwhile (`tombstones` also names those that never had
 *   a row) or moved to another folder is not brought back;
 * - a changed or new row the listing leaves out is kept.
 *
 * Every other row follows the listing, including its absence.
 */
export const applyDirectoryListToCatalog = (
  current: PiSessionCatalogState,
  directory: string,
  items: readonly PiSessionListItem[],
  now: number,
  options: DirectoryListLiveOptions & {
    baseline?: PiSessionCatalogState;
    tombstones?: ReadonlySet<PiSessionId>;
  } = {},
): PiSessionCatalogState => {
  const { baseline = current, tombstones } = options;
  const normalized = normalizedDirectory(directory);
  const listed: PiSessionId[] = [];
  const seen = new Set<PiSessionId>();
  const byId = new Map(current.byId);
  let rowsChanged = false;

  for (const item of items) {
    const session = item?.session;
    if (!session?.id || !session.directory || normalizedDirectory(session.directory) !== normalized) continue;
    if (seen.has(session.id) || tombstones?.has(session.id)) continue;
    const existing = current.byId.get(session.id);
    const before = baseline.byId.get(session.id);
    if (before && !existing) continue;
    if (before && existing !== before && existing!.directory !== normalized) continue;
    seen.add(session.id);
    listed.push(session.id);
    const row = recordFromListItem(item, existing, now, options);
    if (before && existing) {
      if (existing.title !== before.title) row.title = existing.title;
      if (existing.archived !== before.archived && existing.archived !== row.archived) {
        row.archived = existing.archived;
        row.archivedAt = existing.archivedAt;
      }
    }
    if (existing && sameFields(existing, row)) continue;
    byId.set(session.id, row);
    rowsChanged = true;
  }

  const members = current.byDirectory.get(normalized) ?? [];
  const kept: PiSessionId[] = [];
  for (const id of members) {
    if (seen.has(id)) continue;
    const row = current.byId.get(id);
    // A session that moved keeps its row; only this folder's entry goes.
    if (row?.directory !== normalized) continue;
    if (row !== baseline.byId.get(id)) {
      kept.push(id);
    } else {
      byId.delete(id);
      rowsChanged = true;
    }
  }

  const next = [...kept, ...listed];
  const membersChanged = next.length !== members.length || next.some((id, index) => id !== members[index]);
  const state = setListStatus(current, normalized, 'ready');
  if (!rowsChanged && !membersChanged) return state;
  return {
    ...state,
    byId: rowsChanged ? byId : current.byId,
    byDirectory: membersChanged ? new Map(current.byDirectory).set(normalized, next) : current.byDirectory,
  };
};

export const applyLifecycleChange = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  lifecycle: LiveSessionLifecycle,
  retry?: PiRetryInfo,
): PiSessionCatalogState => (
  patchRow(state, sessionId, () => ({ lifecycle, retry: lifecycle === 'retry' ? retry : undefined }))
);

export const applyHydratedChange = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  hydrated: boolean,
): PiSessionCatalogState => patchRow(state, sessionId, () => ({ hydrated }));

export const applyTitleChange = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  title: string,
  updatedAt: number,
): PiSessionCatalogState => patchRow(state, sessionId, () => ({ title, updatedAt }));

/** Does not touch `updatedAt`: the sidebar must not reorder when a title is being written. */
export const applyTitleGenerating = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  generating: boolean,
): PiSessionCatalogState => patchRow(state, sessionId, () => ({ titleGenerating: generating ? true : undefined }));

/**
 * Move a session's recency forward, adding its row when `stub` is given. Only
 * a prompt does this; lifecycle and snapshot events must not reorder the
 * sidebar mid-turn or on a session switch.
 */
export const touchRecordUpdatedAt = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  updatedAt: number,
  stub: { directory: string; lifecycle: LiveSessionLifecycle },
): PiSessionCatalogState => patchRow(
  upsertStubRecord(state, sessionId, stub.directory, stub.lifecycle, updatedAt),
  sessionId,
  (row) => ({ updatedAt: Math.max(row.updatedAt, updatedAt), lifecycle: stub.lifecycle }),
);

/**
 * Set the archive flag. An archived row's time is unknown until the server or
 * the archive action gives it, and auto-delete leaves unknown times alone.
 * Archiving is not activity, so `updatedAt` stays.
 */
export const applyArchiveChange = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  archived: boolean,
  archivedAt?: number,
): PiSessionCatalogState => patchRow(state, sessionId, (row) => ({
  archived,
  archivedAt: archived ? archivedAt ?? row.archivedAt : undefined,
}));

/**
 * Adopt a session detail's message count, which covers the whole transcript
 * and so fills in rows learned from events or lighter listings. A missing
 * count is unknown and changes nothing.
 */
export const applyDetailMessageCount = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  directory: string,
  messageCount: unknown,
): PiSessionCatalogState => {
  if (!Number.isSafeInteger(messageCount) || (messageCount as number) < 0) return state;
  return patchRow(upsertStubRecord(state, sessionId, directory, 'idle'), sessionId, () => ({
    messageCount: messageCount as number,
  }));
};

/**
 * Adopt what a session says about pending input, adding a row for a session
 * that waits and was never listed. Whether the report is newer than the last
 * accepted one is the caller's check.
 */
export const applyPendingInputObservation = (
  state: PiSessionCatalogState,
  sessionId: PiSessionId,
  directory: string,
  pending: PiPendingInputSummary | null,
): PiSessionCatalogState => {
  // A malformed summary is unknown, never empty.
  if (pending !== null && !isValidPendingInputSummary(pending)) return state;
  const listed = pending ? upsertStubRecord(state, sessionId, directory, 'idle') : state;
  return patchRow(listed, sessionId, () => ({ pendingInput: pending }));
};

/**
 * Apply a `GET /api/pi/sessions/pending-input` answer: set each session it
 * names, and clear the rows that were waiting and are no longer named. A row
 * whose value is unknown stays unknown.
 *
 * Each daemon numbers its own stream, so a session counts only when the daemon
 * that runs it answered under its current epoch. Main-daemon entries have no
 * `stream` and use the top-level position. An `incomplete` answer proves
 * nothing about the sessions it leaves out.
 */
export const applyPendingInputListToCatalog = (
  state: PiSessionCatalogState,
  response: PiPendingInputListResponse,
  options: {
    /** Per-session ordering gate, as for a listing. `stream` is undefined for the main daemon. */
    acceptPendingInputObservation?: (sessionId: PiSessionId, sequence: number, stream: string | undefined) => boolean;
    /** The main daemon's epoch, null when it names none. */
    streamEpoch?: string | null;
    acceptProjectStreamEpoch?: (stream: string, epoch: string) => boolean;
    /** The project stream that numbers a session, undefined for the main daemon. */
    streamOf?: (sessionId: PiSessionId) => string | undefined;
  } = {},
): PiSessionCatalogState => {
  const sequenceFor = (stream: string | undefined): number | undefined => {
    if (stream === undefined) {
      return !options.streamEpoch || response.streamEpoch === options.streamEpoch ? response.sequence : undefined;
    }
    const position = response.streams?.[stream];
    return position?.streamEpoch && options.acceptProjectStreamEpoch?.(stream, position.streamEpoch)
      ? position.sequence
      : undefined;
  };
  const observe = (
    catalog: PiSessionCatalogState,
    sessionId: PiSessionId,
    directory: string,
    pending: PiPendingInputSummary | null,
    stream: string | undefined,
  ): PiSessionCatalogState => {
    const sequence = sequenceFor(stream);
    if (sequence === undefined) return catalog;
    if (options.acceptPendingInputObservation?.(sessionId, sequence, stream) === false) return catalog;
    return applyPendingInputObservation(catalog, sessionId, directory, pending);
  };
  let next = state;
  const named = new Set<PiSessionId>();
  for (const { sessionId, directory, pending, stream } of response.sessions) {
    named.add(sessionId);
    next = observe(next, sessionId, directory, pending, stream);
  }
  if (response.incomplete) return next;
  for (const [id, row] of state.byId) {
    if (row.pendingInput && !named.has(id)) next = observe(next, id, row.directory, null, options.streamOf?.(id));
  }
  return next;
};

/** Every row's pending input becomes unknown: a restarted daemon keeps none of the old questions. */
export const resetCatalogPendingInput = (state: PiSessionCatalogState): PiSessionCatalogState => {
  const waiting = [...state.byId.values()].filter((row) => row.pendingInput !== undefined);
  return waiting.reduce((next, row) => patchRow(next, row.id, () => ({ pendingInput: undefined })), state);
};

export const removeRecord = (state: PiSessionCatalogState, sessionId: PiSessionId): PiSessionCatalogState => {
  const existing = state.byId.get(sessionId);
  if (!existing) return state;
  const byId = new Map(state.byId);
  byId.delete(sessionId);
  const members = (state.byDirectory.get(existing.directory) ?? []).filter((id) => id !== sessionId);
  const byDirectory = new Map(state.byDirectory);
  if (members.length > 0) byDirectory.set(existing.directory, members);
  else byDirectory.delete(existing.directory);
  return { ...state, byId, byDirectory };
};

/** One session that is waiting for the user, for badge/switcher surfaces. */
export interface SessionNeedingInput {
  sessionId: PiSessionId;
  directory: string;
  pending: PiPendingInputSummary;
}

/** The sessions that wait for the user, oldest question first. */
export const selectSessionsNeedingInput = (catalog: PiSessionCatalogState): SessionNeedingInput[] => (
  [...catalog.byId.values()]
    .flatMap(({ id, directory, pendingInput }) => (
      pendingInput ? [{ sessionId: id, directory, pending: pendingInput }] : []
    ))
    .sort((left, right) => (
      left.pending.since - right.pending.since || (left.sessionId < right.sessionId ? -1 : 1)
    ))
);

export const sessionsNeedingInputEqual = (
  left: ReadonlyArray<SessionNeedingInput>,
  right: ReadonlyArray<SessionNeedingInput>,
): boolean => (
  left === right || (left.length === right.length && left.every((entry, index) => sameFields(entry, right[index])))
);

const uiSessionByRecord = new WeakMap<LiveSessionRecord, Session>();

/** The row in the shape sidebar, header and mobile lists use; the same object for the same row. */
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

const EMPTY_UI_SESSIONS: Session[] = [];

export const uiSessionListEqual = (left: readonly Session[], right: readonly Session[]): boolean => (
  left === right || (left.length === right.length && left.every((session, index) => session === right[index]))
);

/**
 * Sessions of one folder, or of every folder when `directory` is left out.
 * `null` or an empty folder means no folder is focused, so there is nothing to
 * show. The home folder can have two spellings, which share one view.
 */
export const listUiSessionsFromCatalog = (
  catalog: PiSessionCatalogState,
  { archived = false, directory }: { archived?: boolean; directory?: string | null } = {},
): Session[] => {
  if (directory === null || directory === '') return EMPTY_UI_SESSIONS;
  let ids: Iterable<PiSessionId> = catalog.byId.keys();
  if (directory !== undefined) {
    const normalized = normalizedDirectory(directory);
    const home = getGlobalSessionDirectories();
    const spellings = home.includes(normalized) ? [normalized, ...home] : [normalized];
    ids = new Set(spellings.flatMap((spelling) => catalog.byDirectory.get(spelling) ?? []));
  }
  const sessions: Session[] = [];
  for (const id of ids) {
    const record = catalog.byId.get(id);
    if (record && record.archived === archived) sessions.push(liveSessionRecordToUiSession(record));
  }
  return sessions.length === 0 ? EMPTY_UI_SESSIONS : sessions;
};

export const listLiveSessionRecordsFromCatalog = (catalog: PiSessionCatalogState): LiveSessionRecord[] => (
  [...catalog.byId.values()].filter(({ lifecycle }) => lifecycle === 'busy' || lifecycle === 'retry')
);
