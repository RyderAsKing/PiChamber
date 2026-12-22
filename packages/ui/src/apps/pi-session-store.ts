import {
  applyPiEvent,
  dismissExtensionDialog,
  dropExtensionSurface,
  hydrateSessionFromDetail,
  projectSession,
  createReducerPartMap,
  createReducerState,
  type PiProjectedSession,
  type PiReducerSessionState,
  type PiReducerState,
} from '@/lib/pi/event-reducer';
import { mapWithConcurrency } from '@/lib/concurrency';
import { bootstrapPiDirectory, type PiBootstrapHealth } from '@/lib/pi/bootstrap';
import { recordMobileDiagnostic, recordMobileDiagnosticError } from '@/lib/mobile-error-log';
import { createBrowserUuid } from '@/lib/uuid';
import { getTabClientId } from '@/lib/pi/tab-client-id';
import { PiRequestError, piClient, type PiClientScope } from '@/lib/pi/client';
import { isSessionSwitchingError } from '@/lib/pi/sandboxText';
import { reconnectPiSession } from '@/lib/pi/reconnect';
import { PiStreamCadence } from '@/lib/pi/stream-cadence';
import { invalidateCommandCatalogCache } from '@/lib/pi/commandCatalog';
import { createPiEventStream, setPiSessionStreamEpochResolver, type PiStreamHandle } from '@/lib/pi/transport';
import type { PiExtensionSurfaceDismissEvent, PiSessionEvent, PiSessionListItem, PiSessionOpenUrlEvent, PiPendingInputListResponse, PiPendingInputSummary } from '@/lib/pi/protocol';
import type { PiExtensionSurfaceState } from '@/lib/pi/reducers/customSurfaceReducers';
import { isValidPendingInputSummary } from '@/lib/pi/protocol';
import type { PiSession, PiSessionId, PiSessionLifecycleState, PiThinkingLevel } from '@/lib/pi/types';
import { resolveCreateThinking } from '@/lib/pi/thinking';
import { deriveSessionTitle } from '@/lib/chat/deriveSessionTitle';
import { normalizePath } from '@/lib/pathNormalization';
import { getRuntimeKey, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { notifyRuntimeAuthExpired } from '@/lib/runtime-auth';
import { getPiSessionCatalogCache, type PiSessionCatalogCache } from '@/sync/pi-session-catalog-cache';
import { useConfigStore } from '@/stores/useConfigStore';
import { invalidateSkillsLoadCache, useSkillsStore } from '@/stores/useSkillsStore';
import { adoptServerRunTiming, observeSessionActivityTiming, removeSessionActivityTiming } from '@/sync/session-activity-timing';
import { observeSessionActivityEvent, raiseSessionOrderingBaselines, removeSessionOrdering } from '@/sync/session-ordering';
import { dispatchSessionNotification, notifySessionTurnComplete } from '@/sync/notification-store';
import { cleanupPersistedSessionState } from '@/sync/session-deletion-cleanup';
import { selectAwaitingPromptEcho } from '@/sync/suspend-live-tail-records';
import { useSelectionStore } from '@/sync/selection-store';
import { clearAllRevertNavigations, clearRevertNavigation, getRevertNavigation, setRevertNavigation } from '@/sync/revert-navigation-store';
import {
  applyArchiveChange,
  applyDirectoryListWithReconciliation,
  applyHydratedChange,
  applyLifecycleChange,
  applyPendingInputListToCatalog,
  applyPendingInputObservation,
  applyTitleChange,
  applyTitleGenerating,
  initialCatalog,
  liveSessionRecordToUiSession,
  markDirectoryFailed,
  markDirectoryLoading,
  mapDirectoriesWithRefreshSlot,
  pendingInputEqual,
  removeRecord,
  resetCatalogPendingInput,
  upsertRecord,
  upsertStubRecord,
  touchRecordUpdatedAt,
  type LiveSessionRecord,
  type PiSessionCatalogState,
  type DirectoryListLiveOptions,
} from '@/sync/pi-session-catalog';

import {
  type PiSessionTopic,
  TOPIC_BROADCAST,
  TOPIC_CATALOG,
  TOPIC_DIALOGS,
  TOPIC_CHROME,
  type PiConnectionState,
  type PiSessionsListStatus,
  type PiSessionStoreState,
  type PiSyncReadiness,
  type Listener,
  PI_TRANSCRIPT_EVICTION_SOFT_CAP,
  PI_SYNC_RECOVERY_CONCURRENCY,
  PI_SYNC_RECOVERY_MAX_ATTEMPTS,
  RECOVERABLE_CONNECTION_CODES,
  type PendingFocus,
} from '@/sync/pi-session-store-types';
import {
  catalogLifecycleFromReducer,
  lifecycleFromEvent,
  asError,
  isInvalidSessionError,
  isSessionInUseError,
  isSessionRuntimeConflictError,
  isSessionScopedRefusal,
  delayBeforeRetry,
  initialSessionStoreState,
  applyDetailMessageCount,
  createRecordFromPiSession,
  mergeHydratedSession,
} from '@/sync/pi-session-store-helpers';

export {
  TOPIC_BROADCAST,
  TOPIC_CATALOG,
  TOPIC_DIALOGS,
  TOPIC_CHROME,
  PI_TRANSCRIPT_EVICTION_SOFT_CAP,
  catalogLifecycleFromReducer,
  lifecycleFromEvent,
  asError,
  isInvalidSessionError,
  isSessionInUseError,
  isSessionRuntimeConflictError,
  delayBeforeRetry,
};

export type {
  PiSessionTopic,
  PiConnectionState,
  PiSessionsListStatus,
  PiSessionStoreState,
};

let sharedStore: PiSessionStore | null = null;

const LIFECYCLE_EVENT_NAMES = new Set(['session.snapshot', 'session.interrupted', 'session.deleted']);
const affectsCatalogLifecycle = (event: PiSessionEvent): boolean => (
  lifecycleFromEvent(event) !== undefined || LIFECYCLE_EVENT_NAMES.has(event.name)
);

/** Extract a session detail's pending-input observation for catalog adoption.
 *  `undefined` means unknown (older server) — keep the current value. */
const detailPendingInputOf = (
  detail: { inputState?: { pending: PiPendingInputSummary | null }; lastSequence: number },
): { pending: PiPendingInputSummary | null; sequence: number } | undefined => (
  detail.inputState ? { pending: detail.inputState.pending, sequence: detail.lastSequence } : undefined
);

export const getPiSessionStore = (): PiSessionStore => {
  sharedStore ??= new PiSessionStore();
  return sharedStore;
};

/**
 * Pending-input transition observed on the LIVE `session.input` event path.
 *
 * - `'opened'`: the session's catalog summary went from null/unknown to a
 *   non-null summary (a new blocking request is waiting on the user).
 * - `'cleared'`: the summary went from non-null to null, or the session row
 *   was deleted while non-null, or a live `null` arrived for a session this
 *   store last reported `opened` whose row has since dropped out of the
 *   catalog.
 *
 * Changes in count or `since` while staying non-null emit nothing. List
 * fetches, snapshots, and details never emit — only live `session.input`
 * events (and row deletion) do, plus one `cleared` per needing session on
 * a verified stream-epoch change (the retired daemon's pending requests
 * cannot survive it).
 */
export interface PendingInputTransition {
  type: 'opened' | 'cleared';
  sessionId: PiSessionId;
  directory: string;
  /** The new summary for `'opened'`, `null` for `'cleared'`. */
  pending: PiPendingInputSummary | null;
  /** Server wall clock (epoch ms) at publish, from the live `session.input`
   *  event. Lets alert age math correct for client/server clock skew.
   *  Absent on older servers and on every `'cleared'` transition. */
  serverNow?: number;
}

export type PendingInputTransitionListener = (transition: PendingInputTransition) => void;

export type OpenRequestListener = (event: PiSessionOpenUrlEvent) => void;

/**
 * Receives a draft session's events (`draft: true`: a runtime warmed for a
 * new-session draft). They never reach the reducer or the catalog, so no
 * sidebar row or transcript exists for them. `onReset` fires when every
 * draft runtime is gone: a daemon restart or a runtime switch.
 */
export interface DraftEventListener {
  onEvent: (event: PiSessionEvent) => void;
  onReset: () => void;
}

export const subscribeDraftEvents = (
  listener: DraftEventListener,
): (() => void) => getPiSessionStore().subscribeDraftEvents(listener);

/**
 * Subscribe to Open requests (`session.openUrl`) accepted by the shared
 * store, live or replayed; listeners judge freshness from the payload.
 * Returns an unsubscribe function.
 */
export const subscribeOpenRequests = (
  listener: OpenRequestListener,
): (() => void) => getPiSessionStore().subscribeOpenRequests(listener);

/**
 * A `ctx.ui.custom()` surface this tab held, ended by an accepted
 * `extension.custom.dismiss`. `surface` is the surface as it was just before.
 */
export interface ExtensionSurfaceDismissal {
  sessionId: PiSessionId;
  reason: PiExtensionSurfaceDismissEvent['payload']['reason'];
  surface: PiExtensionSurfaceState;
}
export type ExtensionSurfaceDismissListener = (dismissal: ExtensionSurfaceDismissal) => void;

/**
 * Subscribe to live pending-input transitions on the shared store.
 * Returns an unsubscribe function. Mirrors the store-level subscription
 * style used by `PiSessionStore.subscribe`.
 */
export const subscribePendingInputTransitions = (
  listener: PendingInputTransitionListener,
): (() => void) => getPiSessionStore().subscribePendingInputTransitions(listener);

const viteHot = (import.meta as ImportMeta & { hot?: { dispose: (cb: () => void) => void } }).hot;
if (viteHot) {
  viteHot.dispose(() => {
    sharedStore?.dispose();
    sharedStore = null;
  });
}

/** One connected Pi runtime. The store owns a runtime-wide cluster:
 *  a single event stream, a `reducer.bySession` map, `hydratedSessionIds`, and
 *  a `directory` focus pointer for the sidebar/create flow. The cluster lives
 *  until a runtime switch, `clear()`, or `dispose()`. Switching the focused
 *  project is a pointer change; it never disposes the stream or drops
 *  hydrated sessions. Every async completion is generation- and runtime-
 *  guarded so a stale hydrate cannot commit into a new runtime/focus.
 */
/** A 4xx (other than a timeout) means the server refused the request. */
const isDefiniteRequestRejection = (error: unknown): boolean => error instanceof PiRequestError
  && typeof error.status === 'number'
  && error.status >= 400
  && error.status < 500
  && error.status !== 408;

/** Row-level `stream` naming the main daemon, used when a project daemon's
 *  response carries a main-daemon row. Never a top-level or frame value. */
const MAIN_STREAM_ID = 'main';

/** The project-daemon stream id a frame or response is numbered by, or
 *  undefined for the main daemon. */
const projectStreamOf = (value: unknown): string | undefined => {
  const stream = (value as { stream?: unknown } | null | undefined)?.stream;
  return typeof stream === 'string' && stream.length > 0 && stream !== MAIN_STREAM_ID ? stream : undefined;
};

/** Reducer state without one session's transcript or sequence marker. */
const withoutReducerSession = (reducer: PiReducerState, sessionId: PiSessionId): PiReducerState => {
  if (!reducer.bySession.has(sessionId) && !reducer.lastSequence.has(sessionId)) return reducer;
  const bySession = new Map(reducer.bySession);
  bySession.delete(sessionId);
  const lastSequence = new Map(reducer.lastSequence);
  lastSequence.delete(sessionId);
  return { ...reducer, bySession, lastSequence };
};

export class PiSessionStore {
  private state: PiSessionStoreState;
  private listenersByTopic = new Map<string, Set<Listener>>();
  private stream: { dispose: () => void } | null = null;
  /** Identifies the currently owned stream so callbacks from a replaced
   *  connection cannot change connection chrome. */
  private streamGeneration = 0;
  /** Advances when the owned transport reconnects while an explicit
   *  snapshot recovery may still be in flight. */
  private streamReadyRevision = 0;
  /** Advances only on bootstrap / reconnect / runtime switch / dispose —
   *  guards every async completion that may still be in flight when the
   *  cluster is torn down or restarted. */
  private runtimeGeneration = 0;
  /** Latest archive write per session, so a late failure rolls back only its own change. */
  private archiveRevision = 0;
  private archiveRevisionById = new Map<PiSessionId, number>();
  /** Most-recent directory focus. Used to reject overlapping focus promises
   *  so a stale `selectProject` / `listSessions` cannot commit while a newer
   *  focus is already in flight. */
  private focusGeneration = 0;
  private recovering = false;
  private pendingFocus: PendingFocus | null = null;
  private pendingPreferredSessionId: PiSessionId | null = null;
  private selectionRevision = 0;
  private userSelection: { id: PiSessionId; directory: string | null; revision: number } | null = null;

  private newerSelection(revision: number, directory: string): PiSessionId | null {
    const intent = this.userSelection;
    return intent && intent.revision > revision
      && (!intent.directory || normalizePath(intent.directory) === normalizePath(directory))
      ? intent.id : null;
  }
  private hydratedSessionIds = new Set<PiSessionId>();
  private activityPhaseById = new Map<PiSessionId, 'active' | 'settled'>();
  private pendingPromptById = new Set<PiSessionId>();
  private promptGenerationById = new Map<PiSessionId, number>();
  /** Prompt generation whose send the daemon accepted. Pi marks the run
   *  active before it acknowledges, so state read after acceptance is
   *  authoritative for that send even when its lifecycle events were missed. */
  private acceptedPromptGenerationById = new Map<PiSessionId, number>();
  /** In-flight list-triggered reconciles; `true` when another idle listing
   *  arrived meanwhile and the read must run again once this one ends. */
  private acceptedPromptReconcileInFlight = new Map<PiSessionId, boolean>();
  /** Monotonic clock of last access per resident session. Updated on
   *  `select`, successful `commitHydratedSession`, accepted events, and
   *  explicit `touchLastAccess`. Eviction walks ascending order so the
   *  longest-idle transcript is dropped first when the cap is exceeded. */
  private lastAccessById = new Map<PiSessionId, number>();
  private lastAccessClock = 0;
  /** Last selected session per directory. Updated on `select()` and used
   *  by `start` / `focusProject` to pre-seed the warm path's preferred id
   *  when no other hint is supplied. Cleared on `dispose` /
   *  `resetForRuntime`. Private — callers pass the hint explicitly when
   *  they have a better one (sidebar / project picker history). */
  private lastSelectedByDirectory = new Map<string, PiSessionId>();
  /** Per-directory refresh generation. Bumped every time a directory's
   *  list starts; stale completions (a slow RPC returning after a newer
   *  refresh has begun, or after a runtime switch) commit nothing. Cleared
   *  on `dispose` / `clear` / `resetForRuntime`. */
  private directoryRefreshGenerationByDirectory = new Map<string, number>();
  // Directories queued or in flight in a `refreshAllDirectoryCatalogs` pass,
  // keyed by runtime generation + directory. A concurrent pass (feeder,
  // retention cleanup) joins the existing listing instead of issuing a
  // duplicate `listSessions`; explicit `refreshDirectoryCatalog` calls are
  // unaffected and still supersede.
  private pendingCatalogPassByKey = new Map<string, Promise<void>>();
  /** Committed deletions for the active runtime. A tombstone survives its
   *  echo so an in-flight list, detail, or history response started before
   *  the deletion cannot resurrect the session. Archive and directory moves
   *  keep the session id and never enter this set. Cleared on runtime
   *  switch, clear, and dispose alongside every other runtime-scoped map. */
  private deletedSessionIds = new Set<PiSessionId>();
  private static readonly MAX_DELETED_SESSION_TOMBSTONES = 4_096;
  /** True when the session was authoritatively deleted on this runtime. */
  isDeleted = (sessionId: PiSessionId): boolean => this.deletedSessionIds.has(sessionId);
  /** Test seam: observe committed tombstones without reaching into privates. */
  deletedSessionCountForTests = (): number => this.deletedSessionIds.size;
  private providerRefreshRevisionByDirectory = new Map<string, number>();
  private providerRefreshTaskByDirectory = new Map<string, Promise<void>>();
  private evictionScheduled = false;
  /** Sessions currently being re-fetched because a live event arrived after
   *  their transcript was dropped. Dedupes overlapping prompt/event hydrates. */
  private restoringTranscriptById = new Set<PiSessionId>();
  /** In-flight `getSession` hydrates keyed by session id. Sidebar select,
   *  ChatContainer `ensureHydrated`, and Strict Mode remounts share one
   *  request so overlapping opens cannot race the daemon runtime registry. */
  private hydrateInflightById = new Map<PiSessionId, Promise<void>>();
  /** First-attach transcript prefetch, owned by the store. `open()` starts
   *  one `getSession` for its known preferred session id up front, in
   *  flight while `selectProject` → health → `listSessions` resolve, so
   *  the existence lookup and the first hydrate can share that single
   *  response instead of issuing their own requests. Single-use: every take
   *  clears the field, and the entry is valid only for its recorded
   *  session id, directory, runtime key, and runtime generation. Cleared
   *  on runtime reset/switch, epoch change, focus change, and disposal.
   *  Only `open()` starts or consumes it; every other caller keeps its
   *  current fetch behavior. Reusing the response never skips validation:
   *  generation, deletion-tombstone, and stream-epoch checks run at each
   *  consumption point exactly as they would for a fresh request. */
  private transcriptPrefetch: {
    sessionId: PiSessionId;
    directory: string;
    runtimeKey: string;
    generation: number;
    promise: Promise<Awaited<ReturnType<typeof piClient.getSession>>>;
  } | null = null;
  /** Older-message page requests share one in-flight request per session. */
  private historyInflightById = new Map<PiSessionId, Promise<boolean>>();
  /** Per-session navigation generation. Bumped on every `navigate` so a stale
   *  `hydrate` that started before the navigation cannot restore the old tail
   *  after the authoritative truncation. */
  private navigationGenerationById = new Map<PiSessionId, number>();
  private navigationCounter = 0;
  /** Stream lifetime of the connected daemon. `null` until the first verified
   *  source (health, event, or stamped response) establishes it. A different
   *  value means the daemon restarted and the sequence space reset. */
  private streamEpoch: string | null = null;
  /** Newest accepted event sequence per session in the current stream epoch.
   *  Orders a listing's sampled `live` lifecycle against events: an
   *  observation older than an accepted event must not overwrite it. */
  private lifecycleSequenceById = new Map<PiSessionId, number>();
  /** Newest accepted pending-input sequence per session in the current
   *  stream epoch. Orders every `pendingInput` observation (list-row
   *  `inputState`, `session.input` events, snapshot `inputState`, detail
   *  `inputState`, and the global pending-input list) against each other:
   *  an observation older than an accepted one must not overwrite it.
   *  Cleared on epoch change and runtime reset, like `lifecycleSequenceById`. */
  private pendingInputSequenceById = new Map<PiSessionId, number>();
  /** True once the runtime answered the pending-input list with 404 (older
   *  server without the endpoint). Fetching stops for this runtime until a
   *  runtime switch clears it; unknown stays unknown, never empty. */
  private pendingInputUnsupported = false;
  /** In-flight global pending-input list fetch, coalesced so bootstrap,
   *  recovery, and reconnect triggers share one request. */
  private pendingInputFetchInFlight: Promise<void> | null = null;
  /** A trigger arrived while a fetch was in flight. That response may
   *  predate the trigger (for example an epoch change), so one more fetch
   *  runs when it settles instead of being dropped. */
  private pendingInputRefetchRequested = false;
  /** Sessions needing input whose authoritative metadata was already
   *  demand-fetched once on this runtime lifetime. Bounds the backfill
   *  below to one targeted detail read per session: lists, hydrates, and
   *  recovery re-validation converge afterwards. Cleared on runtime reset
   *  and verified epoch change. */
  private pendingMetadataBackfillAttempted = new Set<PiSessionId>();
  /** Epochs retired by a verified transition. Snapshots, events, and stamped
   *  responses from a retired lifetime are rejected — epochs are opaque, so
   *  retirement (not ordering) is what prevents a stale frame from
   *  downgrading an established baseline. */
  private retiredStreamEpochs = new Set<string>();
  /** Epoch of each project daemon stream (sandboxed projects), keyed by its
   *  opaque `stream` id. A project daemon numbers its own stream, so its
   *  frames, details, and lists are checked here, never against the main
   *  `streamEpoch`. A changed epoch (the daemon restarted) retires the old
   *  one into `retiredStreamEpochs` (epochs are unique per daemon process)
   *  and resets only that stream's sessions. */
  private projectStreamEpochs = new Map<string, string>();
  /** Project stream each session's live state is numbered by. Absent means
   *  the main daemon. */
  private projectStreamBySession = new Map<PiSessionId, string>();
  /**
   * When each session last changed daemons, on a clock that ticks once per
   * change. A detail asked for before a session's last change may come from
   * the daemon it left: it is committed only if it names the daemon that
   * owns the session now (`isResponseEpochCurrent` with `asked`). After a
   * `session.moved` notice the new owner is not known until the next
   * observation, so every earlier answer is refused.
   */
  private ownershipClock = 0;
  private sessionOwnerChangedAt = new Map<PiSessionId, number>();
  private sessionOwnerUnknown = new Set<PiSessionId>();
  private noteSessionOwnerChange(sessionId: PiSessionId, unknown = false): void {
    this.ownershipClock += 1;
    this.sessionOwnerChangedAt.set(sessionId, this.ownershipClock);
    if (unknown) this.sessionOwnerUnknown.add(sessionId);
    else this.sessionOwnerUnknown.delete(sessionId);
  }
  /** Newest opaque project-daemon resume cursor seen on the event stream,
   *  sent back on the next stream so project daemons resume too. */
  private projectEventCursor: string | undefined;
  /** Reconnect-recovery obligations (replay miss / epoch change): known
   *  directory catalogs to re-list and affected residents to re-hydrate.
   *  Mirrored into `state.syncRecovery`; a failed scope stays listed so
   *  partial success is never reported as complete. */
  private recoveryDirectories = new Set<string>();
  private recoveryResidents = new Set<PiSessionId>();
  private recoveryRunning = false;
  /** Incremented for every authoritative recovery signal. A pass only drains
   *  scopes when no newer signal arrived while its reads were in flight. */
  private recoveryRevision = 0;
  private recoveryAttempt = 0;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Adopt the stream epoch from a verified source. Returns `true` when the
   *  value is new information (first contact or a change). The displaced
   *  epoch is recorded as retired so late frames or responses stamped with
   *  it can never downgrade the baseline. */
  private adoptStreamEpoch(epoch: string | undefined | null): boolean {
    if (typeof epoch !== 'string' || epoch.length === 0) return false;
    if (this.streamEpoch === epoch) return false;
    if (this.streamEpoch !== null) this.retiredStreamEpochs.add(this.streamEpoch);
    this.streamEpoch = epoch;
    return true;
  }
  /** True when a stamped response may be committed. A response whose
   *  `streamEpoch` differs from the established epoch — or that was retired
   *  by a verified transition — was generated by a previous daemon process
   *  (stale sequence space) and must be rejected; an unstamped response
   *  cannot be verified and is accepted as today. Accepts `unknown` so
   *  history-page payloads without a stamped epoch still type-check
   *  (unstamped responses are accepted only until an epoch-capable daemon
   *  establishes the first epoch). */
  private isResponseEpochCurrent(response: unknown, asked?: number): boolean {
    const epoch = typeof (response as { streamEpoch?: unknown } | null | undefined)?.streamEpoch === 'string' && ((response as { streamEpoch: string }).streamEpoch.length > 0) ? (response as { streamEpoch: string }).streamEpoch : undefined;
    const stream = projectStreamOf(response);
    const sessionId = (response as { session?: { id?: unknown } } | null | undefined)?.session?.id;
    // Asked before the session last changed daemons, and not answered by
    // its current owner: the daemon it left answered late. Committing it
    // would hand the session back to that daemon.
    if (asked !== undefined && typeof sessionId === 'string' && (this.sessionOwnerChangedAt.get(sessionId) ?? 0) > asked
      && (this.sessionOwnerUnknown.has(sessionId) || this.projectStreamBySession.get(sessionId) !== stream)) {
      return false;
    }
    // A read-only detail (`readOnly`, a project stream, no epoch) was read
    // from the transcript on disk while that project's daemon cannot run.
    // It is history with no sequence space: committed only while no project
    // stream numbers the session's live state, and never bound to one, so
    // the daemon's first epoch is adopted as usual once it starts.
    if (!epoch && stream !== undefined && (response as { readOnly?: unknown } | null | undefined)?.readOnly === true) {
      return typeof sessionId === 'string' && !this.projectStreamBySession.has(sessionId);
    }
    if (stream !== undefined || (typeof sessionId === 'string' && this.projectStreamBySession.has(sessionId))) {
      // A project daemon's response, or a main response for a session last
      // seen on a project daemon: checked against that stream's epoch, and a
      // session that changed daemons is reset before the response commits.
      if (stream !== undefined && (!epoch || !this.acceptProjectStreamEpoch(stream, epoch))) return false;
      if (stream === undefined && (!epoch || epoch !== this.streamEpoch)) return false;
      if (typeof sessionId === 'string') this.moveSessionToStream(sessionId, stream);
      return true;
    }
    if (!epoch) return this.streamEpoch === null;
    if (this.retiredStreamEpochs.has(epoch)) return false;
    if (this.streamEpoch === null) {
      this.streamEpoch = epoch;
      return true;
    }
    return epoch === this.streamEpoch;
  }
  /**
   * `isResponseEpochCurrent` for session lists. A list row's metadata comes
   * from JSONL, which no daemon lifetime makes stale; its `live` and
   * `inputState` are gated per stream by `createDirectoryListGates`. A list
   * naming a project stream without an epoch was read by the main daemon
   * while that project's daemon is not running (stopped, or its sandbox is
   * unavailable): its rows commit as metadata only, no live state is
   * accepted, and nothing is bound to the stream. Any other list is checked
   * like every stamped response.
   */
  private isListResponseCurrent(response: unknown): boolean {
    const epoch = (response as { streamEpoch?: unknown } | null | undefined)?.streamEpoch;
    if (projectStreamOf(response) !== undefined && (typeof epoch !== 'string' || epoch.length === 0)) return true;
    return this.isResponseEpochCurrent(response);
  }
  /**
   * Check a project daemon stream's epoch from a frame or stamped response.
   * A retired epoch is rejected; the stream's first epoch is adopted. A
   * different epoch is only established by that stream's snapshot frame
   * (`onRestart` given): the project daemon restarted, so its old epoch is
   * retired and `onRestart` resets only that stream's sessions. Anything
   * else stamped with an unestablished epoch is rejected, like the main
   * stream's non-snapshot frames after a restart.
   */
  private acceptProjectStreamEpoch(stream: string, epoch: string, onRestart?: (sessionIds: PiSessionId[]) => void): boolean {
    if (this.retiredStreamEpochs.has(epoch)) return false;
    const known = this.projectStreamEpochs.get(stream);
    if (known === epoch) return true;
    if (known !== undefined && !onRestart) return false;
    this.projectStreamEpochs.set(stream, epoch);
    if (known !== undefined) {
      this.retiredStreamEpochs.add(known);
      const affected: PiSessionId[] = [];
      for (const [sessionId, sessionStream] of this.projectStreamBySession) {
        if (sessionStream === stream) affected.push(sessionId);
      }
      onRestart?.(affected);
    }
    return true;
  }
  /** True when the session has live state numbered by some stream. */
  private hasSessionLiveState(sessionId: PiSessionId, reducer = this.state.reducer): boolean {
    return reducer.lastSequence.has(sessionId)
      || reducer.bySession.has(sessionId)
      || this.lifecycleSequenceById.has(sessionId)
      || this.pendingInputSequenceById.has(sessionId)
      || this.hydratedSessionIds.has(sessionId);
  }
  /**
   * Record that the session's live state is now numbered by `stream`
   * (undefined: the main daemon). State numbered by another stream is
   * reset and re-fetched first. Returns true when a reset happened.
   */
  private moveSessionToStream(sessionId: PiSessionId, stream: string | undefined): boolean {
    const current = this.projectStreamBySession.get(sessionId);
    if (current === stream) return false;
    const reset = this.hasSessionLiveState(sessionId);
    if (reset) this.finishMovedSessions(this.resetMovedSessionState([sessionId]));
    if (stream === undefined) this.projectStreamBySession.delete(sessionId);
    else this.projectStreamBySession.set(sessionId, stream);
    this.noteSessionOwnerChange(sessionId);
    return reset;
  }
  /**
   * For list and pending-input observations: true when the observation's
   * stream is the one the session's live state is numbered by, binding a
   * session that has no live state yet. A mismatch is rejected (unknown);
   * the live event path or a `session.moved` notice resets it.
   */
  private bindObservationStream(sessionId: PiSessionId, stream: string | undefined): boolean {
    const current = this.projectStreamBySession.get(sessionId);
    if (current === stream) return true;
    if (this.hasSessionLiveState(sessionId)) return false;
    if (stream === undefined) this.projectStreamBySession.delete(sessionId);
    else this.projectStreamBySession.set(sessionId, stream);
    this.noteSessionOwnerChange(sessionId);
    return true;
  }
  /**
   * A list row's `live`/`inputState` is numbered by the list's daemon, or,
   * when the row names its own `stream` (`'main'` for the main daemon) and
   * `streamEpoch`, by that daemon. Accepted only when that stream's epoch is
   * current and the session's live state is numbered by the same stream.
   */
  private isListRowStreamCurrent(sessionId: PiSessionId, listStream: string | undefined, item: PiSessionListItem | undefined): boolean {
    let stream = listStream;
    if (typeof item?.stream === 'string' && item.stream.length > 0) {
      stream = item.stream === MAIN_STREAM_ID ? undefined : item.stream;
      if (!this.isStreamEpochCurrent(stream, item.streamEpoch)) return false;
    }
    return this.bindObservationStream(sessionId, stream);
  }
  /** Established epoch for a stream: the main epoch, or a project stream's
   *  (adopting a first or newer one through `acceptProjectStreamEpoch`). */
  private isStreamEpochCurrent(stream: string | undefined, epoch: string | null | undefined): boolean {
    if (!epoch) return false;
    if (stream === undefined) return epoch === this.streamEpoch;
    return this.acceptProjectStreamEpoch(stream, epoch);
  }
  /**
   * Drop the live state of sessions whose owning daemon changed (a
   * `session.moved` notice, frames from another daemon, or a restarted
   * project daemon): their sequence markers, transcripts, and hydration
   * claims belong to the old daemon's stream. Busy rows settle quietly
   * (unless this client is still sending), pending input returns to unknown
   * with a `cleared` transition, and catalog metadata stays. The result is
   * passed to `finishMovedSessions` once state is committed.
   */
  private resetMovedSessionState(ids: Iterable<PiSessionId>): {
    residents: PiSessionId[];
    directories: string[];
    cleared: PendingInputTransition[];
    touched: PiSessionId[];
  } {
    const residents: PiSessionId[] = [];
    const directories = new Set<string>();
    const cleared: PendingInputTransition[] = [];
    const touched: PiSessionId[] = [];
    let catalog = this.state.catalog;
    let reducer = this.state.reducer;
    for (const sessionId of new Set(ids)) {
      touched.push(sessionId);
      const record = catalog.byId.get(sessionId);
      if (record) directories.add(record.directory);
      if (record?.pendingInput != null || (!record && this.openedPendingInputById.has(sessionId))) {
        const directory = record?.directory ?? this.openedPendingInputById.get(sessionId) ?? '';
        cleared.push({ type: 'cleared', sessionId, directory, pending: null });
      }
      if (record && record.pendingInput !== undefined) {
        const byId = new Map(catalog.byId);
        byId.set(sessionId, { ...record, pendingInput: undefined });
        catalog = { ...catalog, byId };
      }
      const current = catalog.byId.get(sessionId);
      if ((current?.lifecycle === 'busy' || current?.lifecycle === 'retry') && !this.pendingPromptById.has(sessionId)) {
        catalog = applyLifecycleChange(catalog, sessionId, 'idle');
        removeSessionActivityTiming(sessionId);
      }
      this.lifecycleSequenceById.delete(sessionId);
      this.pendingInputSequenceById.delete(sessionId);
      this.pendingMetadataBackfillAttempted.delete(sessionId);
      if (this.hydratedSessionIds.delete(sessionId)) residents.push(sessionId);
      this.restoringTranscriptById.delete(sessionId);
      this.hydrateInflightById.delete(sessionId);
      this.historyInflightById.delete(sessionId);
      const generation = this.navigationGenerationById.get(sessionId);
      if (generation !== undefined) this.navigationGenerationById.set(sessionId, generation + 1);
      reducer = withoutReducerSession(reducer, sessionId);
    }
    if (touched.length > 0) {
      this.state = { ...this.state, catalog, reducer, hydratedSessionIds: new Set(this.hydratedSessionIds) };
    }
    return { residents, directories: [...directories], cleared, touched };
  }
  /** Publish a `resetMovedSessionState` result and re-fetch the sessions
   *  (residents) and their folders from their current owners. */
  private finishMovedSessions(result: ReturnType<PiSessionStore['resetMovedSessionState']>): void {
    if (result.touched.length === 0) return;
    this.emitPendingInputTransitions(result.cleared);
    this.emit([TOPIC_CHROME, TOPIC_CATALOG, ...result.touched.map((id) => `session:${id}`)]);
    if (result.residents.length > 0 || result.directories.length > 0) {
      this.queueSyncRecovery({ directories: result.directories, residents: result.residents });
    }
  }
  /**
   * Ordering gate for the `live` lifecycle a listing samples from resident
   * runtimes. Only a list stamped with the established epoch can be ordered
   * against events; an observation is accepted when its sequence is not
   * older than any accepted event or hydrated detail for that session.
   * `commit` runs after the list is applied: it advances the per-session
   * ordering marker and adopts the server run clock for busy/retry rows the
   * catalog actually holds. List observations never notify, promote
   * activity order, settle a turn clock, or mark a row hydrated.
   */
  private createListLiveGate(
    response: { streamEpoch?: unknown },
    { streamAttaching = false }: { streamAttaching?: boolean } = {},
  ): {
    options: DirectoryListLiveOptions | undefined;
    commit: (items: readonly PiSessionListItem[]) => void;
  } {
    const epoch = typeof response.streamEpoch === 'string' && response.streamEpoch.length > 0 ? response.streamEpoch : null;
    const listStream = projectStreamOf(response);
    if (!this.isStreamEpochCurrent(listStream, epoch)) return { options: undefined, commit: () => undefined };
    // A list-asserted busy row is kept current only by live events. Without
    // an attached stream (for example no folder focused) nothing could ever
    // settle it, so the observation stays unknown. First attach (`open`)
    // passes `streamAttaching` for the stream it attaches right after.
    if (!this.stream && !streamAttaching) return { options: undefined, commit: () => undefined };
    const accepted = new Set<PiSessionId>();
    const acceptedSends = new Set<PiSessionId>();
    const options: DirectoryListLiveOptions = {
      acceptLiveObservation: (sessionId, sequence, item) => {
        if (!Number.isSafeInteger(sequence) || sequence < 0) return false;
        if (!this.isListRowStreamCurrent(sessionId, listStream, item)) return false;
        // A hydrated transcript's cursor is authoritative lifecycle state (its
        // row mirrors the reducer); a cold session's reducer cursor only
        // reflects content events, which cannot change lifecycle.
        const newest = Math.max(
          this.lifecycleSequenceById.get(sessionId) ?? -1,
          this.hydratedSessionIds.has(sessionId) ? (this.state.reducer.lastSequence.get(sessionId) ?? -1) : -1,
        );
        if (sequence < newest) return false;
        // A prompt this client is still sending owns the row's lifecycle: a
        // list sampled before the daemon took it would report idle. Once the
        // daemon accepted it, an idle list is only a hint (it may predate the
        // acceptance); `commit` confirms it from session detail instead.
        if (this.pendingPromptById.has(sessionId)) {
          const generation = this.promptGenerationById.get(sessionId);
          if (generation !== undefined && this.acceptedPromptGenerationById.get(sessionId) === generation) {
            acceptedSends.add(sessionId);
          }
          return false;
        }
        accepted.add(sessionId);
        return true;
      },
    };
    const commit = (items: readonly PiSessionListItem[]) => {
      if (!this.isStreamEpochCurrent(listStream, epoch)) return;
      for (const item of items) {
        if (item.live?.lifecycle === 'idle' && acceptedSends.has(item.session.id)) {
          this.reconcileAcceptedPromptFromList(item.session.id);
        }
      }
      if (accepted.size === 0) return;
      for (const item of items) {
        const live = item.live;
        if (!live || !accepted.has(item.session.id)) continue;
        const sessionId = item.session.id;
        if ((this.lifecycleSequenceById.get(sessionId) ?? -1) < live.sequence) {
          this.lifecycleSequenceById.set(sessionId, live.sequence);
        }
        if (live.lifecycle === 'idle' || typeof live.runStartedAt !== 'number') continue;
        if (this.state.catalog.byId.get(sessionId)?.lifecycle !== live.lifecycle) continue;
        adoptServerRunTiming(sessionId, live.runStartedAt, live.serverNow);
      }
    };
    return { options, commit };
  }
  /**
   * Ordering gate for a listing's sampled `inputState`. Mirrors
   * `acceptLiveObservation`: only a list stamped with the established epoch
   * can be ordered, an observation is accepted when its sequence is not
   * older than the newest accepted pending-input observation for that
   * session, and without an attached stream (or an attaching first-attach
   * stream) the observation stays unknown. `commit` advances the
   * per-session markers for the accepted rows.
   */
  private createListPendingInputGate(
    response: { streamEpoch?: unknown },
    { streamAttaching = false }: { streamAttaching?: boolean } = {},
  ): {
    options: DirectoryListLiveOptions | undefined;
    commit: (items: readonly PiSessionListItem[]) => void;
  } {
    const epoch = typeof response.streamEpoch === 'string' && response.streamEpoch.length > 0 ? response.streamEpoch : null;
    const listStream = projectStreamOf(response);
    if (!this.isStreamEpochCurrent(listStream, epoch)) return { options: undefined, commit: () => undefined };
    if (!this.stream && !streamAttaching) return { options: undefined, commit: () => undefined };
    const accepted = new Map<PiSessionId, number>();
    const options: DirectoryListLiveOptions = {
      acceptPendingInputObservation: (sessionId, sequence, item) => {
        if (!Number.isSafeInteger(sequence) || sequence < 0) return false;
        if (!this.isListRowStreamCurrent(sessionId, listStream, item)) return false;
        if (sequence < (this.pendingInputSequenceById.get(sessionId) ?? -1)) return false;
        const known = accepted.get(sessionId);
        if (known === undefined || sequence > known) accepted.set(sessionId, sequence);
        return true;
      },
    };
    const commit = (items: readonly PiSessionListItem[]) => {
      if (!this.isStreamEpochCurrent(listStream, epoch)) return;
      if (accepted.size === 0) return;
      const sequences = new Map<PiSessionId, number>();
      for (const item of items) {
        if (item.inputState && accepted.has(item.session.id)) sequences.set(item.session.id, item.inputState.sequence);
      }
      for (const [sessionId, sequence] of accepted) {
        const observed = sequences.get(sessionId) ?? sequence;
        if ((this.pendingInputSequenceById.get(sessionId) ?? -1) < observed) {
          this.pendingInputSequenceById.set(sessionId, observed);
        }
      }
    };
    return { options, commit };
  }
  /**
   * Merge the `live` and pending-input ordering gates for one stamped
   * list response. Both ride the same `DirectoryListLiveOptions` object
   * into `applyDirectoryListWithReconciliation`; both commit their
   * per-session markers after the list applies.
   */
  private createDirectoryListGates(
    response: { streamEpoch?: unknown },
    { streamAttaching = false }: { streamAttaching?: boolean } = {},
  ): {
    options: DirectoryListLiveOptions | undefined;
    commit: (items: readonly PiSessionListItem[]) => void;
  } {
    const liveGate = this.createListLiveGate(response, { streamAttaching });
    const inputGate = this.createListPendingInputGate(response, { streamAttaching });
    const options = liveGate.options || inputGate.options
      ? { ...liveGate.options, ...inputGate.options }
      : undefined;
    const commit = (items: readonly PiSessionListItem[]): void => {
      liveGate.commit(items);
      inputGate.commit(items);
    };
    return { options, commit };
  }
  /**
   * Adopt a health-verified stream epoch. On a change from an established
   * epoch, reset every resident transcript and cursor (the new daemon's
   * sequence space is unrelated) and queue recovery of former residents and
   * all known directories. Optimistic prompts, drafts, and navigation are
   * preserved. Returns the former residents for a change from an
   * established epoch, or null for first contact / no change.
   */
  private applyVerifiedEpochChange(epoch: string): Set<PiSessionId> | null {
    const changed = this.streamEpoch !== null && this.streamEpoch !== epoch;
    if (!this.adoptStreamEpoch(epoch) || !changed) return null;
    const previousResidents = this.resetForEpochChange();
    this.state = {
      ...this.state,
      reducer: createReducerState(),
      hydratedSessionIds: new Set(this.hydratedSessionIds),
    };
    this.queueSyncRecovery({ directories: 'all-known', residents: previousResidents });
    return previousResidents;
  }
  /** Transport callback for a health-verified epoch change on an attached
   *  stream (first attach or reconnect): reset, recover, and notify. */
  private handleVerifiedEpochChange(epoch: string): void {
    const previousResidents = this.applyVerifiedEpochChange(epoch);
    if (previousResidents) {
      this.emit([TOPIC_CHROME, TOPIC_CATALOG, ...[...previousResidents].map((id) => `session:${id}`)]);
    }
  }
  /**
   * A verified stream-epoch change (daemon restart) invalidates every
   * resident transcript and per-session cursor in one cluster-level reset:
   * the new daemon's sequence space is unrelated to the old one, so old
   * cursors and live transcript rows are incompatible. Optimistic UI state
   * (pending prompts, drafts, attachments, navigation intent) is owned by
   * dedicated stores and preserved; catalog metadata survives and is
   * re-validated by the recovery pass. Returns the ids that were
   * hydrated before the reset so recovery can re-fetch them.
   */
  private resetForEpochChange(): Set<PiSessionId> {
    const previouslyHydrated = new Set(this.hydratedSessionIds);
    // The restarted daemon has none of the old one's draft sessions.
    this.emitDraftReset();
    // Every pending request died with the retired daemon lifetime, but rows
    // that recovery never re-lists (e.g. stubs whose directory is never
    // listed) would stay `undefined` forever while their toast and OS
    // notification linger. Emit one authoritative `cleared` per session that
    // was needing input so alert surfaces dismiss; the rows themselves
    // still go to `undefined` (unknown) below. Only this verified-epoch-
    // change path emits: first epoch establishment never reaches here, and
    // runtime switches dismiss everything through their own reset.
    const epochCleared: PendingInputTransition[] = [];
    for (const record of this.state.catalog.byId.values()) {
      if (record.pendingInput == null) continue;
      epochCleared.push({
        type: 'cleared',
        sessionId: record.id,
        directory: record.directory,
        pending: null,
      });
    }
    // Sessions opened live whose rows have since dropped out of the catalog
    // have no row to walk, but their alerts are still up.
    for (const [sessionId, directory] of this.openedPendingInputById) {
      if (this.state.catalog.byId.has(sessionId)) continue;
      epochCleared.push({ type: 'cleared', sessionId, directory, pending: null });
    }
    this.lifecycleSequenceById.clear();
    // The new daemon's sequence space is unrelated: drop every accepted
    // pending-input marker and return all rows to unknown. Recovery
    // re-establishes the state through directory lists and the global
    // pending-input fetch.
    this.pendingInputSequenceById.clear();
    // A new epoch means the daemon restarted and may have been upgraded:
    // retry the global list even after a 404 latched it as unsupported.
    this.pendingInputUnsupported = false;
    this.pendingInputFetchInFlight = null;
    this.pendingInputRefetchRequested = false;
    this.pendingMetadataBackfillAttempted.clear();
    this.hydratedSessionIds.clear();
    this.restoringTranscriptById.clear();
    this.hydrateInflightById.clear();
    this.historyInflightById.clear();
    // A pre-epoch response belongs to a retired sequence space; it must
    // not be consumed by the recovery reads on the new lifetime.
    this.clearTranscriptPrefetch();
    // Stale history completions reject through navigation generation too.
    for (const [id, gen] of this.navigationGenerationById) this.navigationGenerationById.set(id, gen + 1);
    this.settleCarriedOverActivity();
    const unknownPending = resetCatalogPendingInput(this.state.catalog);
    if (unknownPending !== this.state.catalog) this.state = { ...this.state, catalog: unknownPending };
    // State is committed: notify through the same mechanism the live path
    // uses. The per-session sequence markers were dropped above, so a
    // new-epoch `session.input` still transitions unknown -> non-null
    // (`opened`) and cannot duplicate this `cleared`.
    this.emitPendingInputTransitions(epochCleared);
    return previouslyHydrated;
  }
  /**
   * Every turn observed on the previous daemon lifetime ended with it, and a
   * new daemon sends nothing for runs it does not hold. Settle busy/retry
   * rows to idle quietly (no notification, reorder, or "Worked for"
   * duration); the new daemon re-asserts real work through its events and
   * the recovery lists' `live` status. Runs before any new-epoch frame is
   * applied. A prompt this client is still sending owns its own settle.
   */
  private settleCarriedOverActivity(): void {
    let catalog = this.state.catalog;
    for (const record of catalog.byId.values()) {
      if (record.lifecycle !== 'busy' && record.lifecycle !== 'retry') continue;
      if (this.pendingPromptById.has(record.id)) continue;
      catalog = applyLifecycleChange(catalog, record.id, 'idle');
      removeSessionActivityTiming(record.id);
    }
    if (catalog !== this.state.catalog) this.state = { ...this.state, catalog };
  }
  /**
   * Queue reconnect-recovery obligations. `directories: 'all-known'` re-lists
   * every directory the catalog knows (a replay miss or epoch change can
   * hide creates and deletions in any of them); explicit scopes add targeted
   * work. Additive and idempotent; starts a bounded recovery pass.
   */
  private queueSyncRecovery(scope: { directories?: 'all-known' | Iterable<string>; residents?: Iterable<PiSessionId> }): void {
    // Every recovery signal (resync snapshot, verified epoch change)
    // re-reads the global pending-input list: it is the cross-directory
    // source the directory re-lists cannot provide. Non-blocking; failure
    // keeps prior state and retries on the next recovery/reconnect trigger.
    this.refreshPendingInputList();
    let requested = false;
    let added = false;
    if (scope.directories === 'all-known') {
      for (const directory of this.state.catalog.listStatusByDirectory.keys()) {
        if (!directory) continue;
        requested = true;
        if (!this.recoveryDirectories.has(directory)) {
          this.recoveryDirectories.add(directory);
          added = true;
        }
      }
    } else if (scope.directories) {
      for (const directory of scope.directories) {
        const normalized = normalizePath(directory);
        if (!normalized) continue;
        requested = true;
        if (!this.recoveryDirectories.has(normalized)) {
          this.recoveryDirectories.add(normalized);
          added = true;
        }
      }
    }
    if (scope.residents) {
      for (const resident of scope.residents) {
        if (!resident) continue;
        requested = true;
        if (!this.recoveryResidents.has(resident)) {
          this.recoveryResidents.add(resident);
          added = true;
        }
      }
    }
    if (!requested) return;
    // Even when every scope was already present, a newer resync/epoch signal
    // means an in-flight read must not drain that obligation as if it covered
    // the newer baseline.
    this.recoveryRevision += 1;
    this.recoveryAttempt = 0;
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
    if (added) this.publishSyncRecoveryState();
    void this.runSyncRecovery();
  }
  /** Mirror the obligation sets into state. `syncReadiness` is `'recovering'`
   *  while obligations (or an active retry cycle) exist. */
  private publishSyncRecoveryState(): void {
    const directories = [...this.recoveryDirectories];
    const residents = [...this.recoveryResidents];
    const readiness: PiSyncReadiness = directories.length === 0 && residents.length === 0 ? 'ready' : 'recovering';
    const previous = this.state.syncRecovery;
    const unchanged = readiness === this.state.syncReadiness
      && previous.directories.length === directories.length
      && previous.residents.length === residents.length
      && directories.every((directory, index) => previous.directories[index] === directory)
      && residents.every((resident, index) => previous.residents[index] === resident);
    if (unchanged) return;
    this.state = {
      ...this.state,
      syncReadiness: readiness,
      syncRecovery: { directories, residents },
    };
    this.emitChrome();
  }
  /** Reset all recovery state (runtime switch, clear, dispose). */
  private clearSyncRecovery(): void {
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
    this.recoveryDirectories.clear();
    this.recoveryResidents.clear();
    this.recoveryRunning = false;
    this.recoveryRevision += 1;
    this.recoveryAttempt = 0;
    this.publishSyncRecoveryState();
  }
  /**
   * Run one bounded recovery pass: affected residents first (the selected
   * session outranks the rest), then known directory catalogs — each under
   * bounded concurrency with full generation/runtime/epoch guards. A failed
   * scope keeps its obligation (partial success is never complete), and a
   * bounded backoff retry cycle re-runs remaining scopes; once the cycle's
   * attempts are exhausted the obligations stay parked and visible until
   * the next stream-health signal or reconnect re-queues them.
   */
  private async runSyncRecovery(): Promise<void> {
    if (this.recoveryRunning) return;
    if (this.recoveryDirectories.size === 0 && this.recoveryResidents.size === 0) {
      this.publishSyncRecoveryState();
      return;
    }
    this.recoveryRunning = true;
    const expected = this.runtimeGeneration;
    const runtimeKey = getRuntimeKey();
    const expectedEpoch = this.streamEpoch;
    const recoveryRevision = this.recoveryRevision;
    const passIsCurrent = () => expected === this.runtimeGeneration
      && runtimeKey === getRuntimeKey()
      && expectedEpoch === this.streamEpoch
      && recoveryRevision === this.recoveryRevision;
    try {
      // 1. Affected residents. The selected session recovers first; every
      //    other resident follows under bounded concurrency. Live events
      //    and user mutations keep overlaying: fetched details commit
      //    through `commitHydratedSession`, which preserves newer resident
      //    content and already loaded older history pages.
      const selected = this.state.selectedSessionId;
      const orderedResidents = [...this.recoveryResidents].sort((a, b) => (a === selected ? -1 : b === selected ? 1 : 0));
      await mapWithConcurrency(orderedResidents, PI_SYNC_RECOVERY_CONCURRENCY, async (sessionId) => {
        if (!passIsCurrent()) return;
        if (!this.recoveryResidents.has(sessionId)) return;
        if (this.isDeleted(sessionId)) {
          this.recoveryResidents.delete(sessionId);
          return;
        }
        const directory = this.resolveSessionDirectory(sessionId) ?? this.state.directory ?? undefined;
        if (!directory) return; // obligation retained until the session's directory is known
        try {
          const asked = this.ownershipClock;
          const detail = await piClient.getSession(sessionId, { directory, runtimeKey });
          if (!passIsCurrent()) return;
          if (detail.session.id !== sessionId) return;
          if (this.isDeleted(sessionId)) {
            this.recoveryResidents.delete(sessionId);
            return;
          }
          // A stale-epoch response predates the daemon restart; keep the
          // obligation so the next pass re-reads from the current daemon.
          if (!this.isResponseEpochCurrent(detail, asked) || !passIsCurrent()) return;
          const current = this.state.reducer.bySession.get(sessionId);
          if (!current || current.lastSequence <= detail.lastSequence) {
            if ((detail.lifecycle === 'busy' || detail.lifecycle === 'retry') && typeof (detail as { runStartedAt?: number }).runStartedAt === 'number') {
              adoptServerRunTiming(detail.session.id, (detail as { runStartedAt: number }).runStartedAt, (detail as { serverNow?: number }).serverNow);
            }
            this.commitSessionDetail(detail);
          }
          this.recoveryResidents.delete(sessionId);
        } catch (error) {
          if (passIsCurrent() && isInvalidSessionError(error)) {
            // A replay miss can hide the deletion event. The authoritative
            // detail 404 is equivalent evidence: commit the deletion and
            // drain this resident instead of parking an impossible retry.
            this.commitDeletion(sessionId, directory);
            this.recoveryResidents.delete(sessionId);
          }
          // Other failures keep the retry obligation; partial success is not empty.
        }
        this.publishSyncRecoveryState();
      });
      if (!passIsCurrent()) return;
      // 2. Known directory catalogs. `refreshDirectoryCatalog` preserves
      //    prior rows on failure and marks the directory `'failed'` —
      //    failure stays scoped, never an empty success.
      const focusedDirectory = this.state.directory ? normalizePath(this.state.directory) : null;
      const orderedDirectories = [...this.recoveryDirectories].sort((a, b) => (a === focusedDirectory ? -1 : b === focusedDirectory ? 1 : 0));
      await mapWithConcurrency(orderedDirectories, PI_SYNC_RECOVERY_CONCURRENCY, async (directory) => {
        if (!passIsCurrent()) return;
        if (!this.recoveryDirectories.has(directory)) return;
        try {
          const result = await this.refreshDirectoryCatalog(directory);
          // A failed or superseded listing keeps its obligation (partial
          // success is not complete); only a current successful refresh
          // drains the scope.
          if (result.ok && passIsCurrent()) this.recoveryDirectories.delete(directory);
        } catch {
          // Failure keeps the retry obligation.
        }
        this.publishSyncRecoveryState();
      });
    } finally {
      this.recoveryRunning = false;
      if (
        expected === this.runtimeGeneration
        && runtimeKey === getRuntimeKey()
        && (this.recoveryDirectories.size > 0 || this.recoveryResidents.size > 0)
        && (recoveryRevision !== this.recoveryRevision || expectedEpoch !== this.streamEpoch)
      ) {
        void this.runSyncRecovery();
      }
    }
    if (expected !== this.runtimeGeneration || runtimeKey !== getRuntimeKey()) return;
    this.publishSyncRecoveryState();
    if (this.recoveryDirectories.size > 0 || this.recoveryResidents.size > 0) {
      if (recoveryRevision !== this.recoveryRevision || expectedEpoch !== this.streamEpoch) {
        // A newer authoritative signal superseded this pass. Start its pass
        // immediately rather than charging it as a failed retry.
        void this.runSyncRecovery();
        return;
      }
      // Bounded backoff retry for the failed scopes.
      this.recoveryAttempt += 1;
      if (this.recoveryAttempt <= PI_SYNC_RECOVERY_MAX_ATTEMPTS) {
        const delayMs = Math.min(16_000, 1_000 * 2 ** (this.recoveryAttempt - 1));
        if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
        this.recoveryTimer = setTimeout(() => {
          this.recoveryTimer = null;
          void this.runSyncRecovery();
        }, delayMs);
      }
      // Attempts exhausted: obligations stay parked until the next
      // stream-health signal or reconnect re-queues them.
    }
  }
  /** Missed-deletion baseline entry point (see
   *  `useAuthoritativeSessionCleanup`): a session present in an established
   *  complete authoritative catalog baseline but omitted from a later
   *  complete snapshot was deleted while no replay window covered it.
   *  Funneling through the shared commit adds a tombstone so an in-flight
   *  list, detail, or history response started before the daemon-side
   *  deletion cannot resurrect the row. Idempotent for duplicates. */
  commitMissedDeletion = (sessionId: PiSessionId, directory: string): boolean =>
    this.commitDeletion(sessionId, directory);
  /**
   * Shared deletion commit. Every deletion path (local `remove()`,
   * authoritative `INVALID_SESSION` on hydrate or preferred-id lookup,
   * explicit `session.deleted` event, missed-deletion baseline) funnels
   * through here so catalog, transcript, selection, live activity, and
   * persisted drafts stay consistent. The tombstone is added first so late
   * completions that started before the deletion cannot resurrect the row.
   * Persisted cleanup is runtime+directory+session scoped; stale-runtime or
   * global identities are ignored by the helper. An `INVALID_SESSION` uses
   * this same normal cleanup and navigates away: when the deleted session
   * was selected, selection falls through to the next active session or
   * clears when none remains. Other load errors (including `SESSION_IN_USE`)
   * keep their per-session load error and selection via `failSessionLoad`.
   */
  private commitDeletion(
    sessionId: PiSessionId,
    directory?: string,
  ): boolean {
    if (!sessionId) return false;
    const wasDeleted = this.deletedSessionIds.has(sessionId);
    this.deletedSessionIds.add(sessionId);
    let evictedTombstone: PiSessionId | undefined;
    if (this.deletedSessionIds.size > PiSessionStore.MAX_DELETED_SESSION_TOMBSTONES) {
      evictedTombstone = this.deletedSessionIds.values().next().value;
      if (evictedTombstone) this.deletedSessionIds.delete(evictedTombstone);
    }
    const recordDirectory = directory
      ?? this.state.catalog.byId.get(sessionId)?.directory
      ?? this.state.sessions.find((item) => item.session.id === sessionId)?.session.directory
      ?? this.state.reducer.bySession.get(sessionId)?.directory;
    if (recordDirectory && recordDirectory !== 'global') {
      try {
        cleanupPersistedSessionState({ runtimeKey: getRuntimeKey(), directory: recordDirectory, sessionId });
      } catch {
        // Persisted cleanup is best-effort; the in-memory tombstone still guards resurrection.
      }
    }
    // Selection preferences are keyed by session id only (no runtime or
    // directory scope), so they are forgotten for every authoritative
    // deletion — including directory-unknown ids the scoped cleanup skips.
    // Archive never reaches this commit, so restorable sessions keep theirs.
    try {
      useSelectionStore.getState().forgetSession(sessionId);
    } catch {
      // Selection cleanup is best-effort; the in-memory tombstone still guards resurrection.
    }
    removeSessionActivityTiming(sessionId);
    removeSessionOrdering(sessionId);
    clearRevertNavigation(sessionId);
    this.navigationGenerationById.delete(sessionId);
    // The catalog row is gone; its pending-input marker goes with it so a
    // same-id row re-created later starts from unknown, not a stale floor.
    this.pendingInputSequenceById.delete(sessionId);
    this.historyInflightById.delete(sessionId);
    this.hydrateInflightById.delete(sessionId);
    this.restoringTranscriptById.delete(sessionId);
    const hadResident = this.state.reducer.bySession.has(sessionId)
      || this.hydratedSessionIds.has(sessionId)
      || this.state.catalog.byId.has(sessionId)
      || this.state.sessions.some((item) => item.session.id === sessionId);
    // A row deleted while its pending-input summary is non-null clears the
    // alert state: emit a live `cleared` transition for it (deletions never
    // come from list/snapshot/detail/epoch paths, so the live-only rule holds).
    const deletedPending = this.state.catalog.byId.get(sessionId)?.pendingInput ?? null;
    const deletedDirectory = this.state.catalog.byId.get(sessionId)?.directory ?? directory ?? '';
    const sessions = this.state.sessions.filter((item) => item.session.id !== sessionId);
    const selectedSessionId = this.state.selectedSessionId === sessionId
      ? (sessions.find((item) => !item.session.archived)?.session.id ?? null)
      : this.state.selectedSessionId;
    const nextBySession = new Map(this.state.reducer.bySession);
    nextBySession.delete(sessionId);
    const nextLastSequence = new Map(this.state.reducer.lastSequence);
    // Tombstones and retained deletion cursors share the same memory bound.
    if (evictedTombstone) nextLastSequence.delete(evictedTombstone);
    // Preserve the deletion cursor when the event already advanced it; otherwise keep the prior cursor.
    const eventCursor = this.state.reducer.lastSequence.get(sessionId);
    if (eventCursor !== undefined) nextLastSequence.set(sessionId, eventCursor);
    else nextLastSequence.delete(sessionId);
    this.hydratedSessionIds.delete(sessionId);
    this.activityPhaseById.delete(sessionId);
    this.pendingPromptById.delete(sessionId);
    this.promptGenerationById.delete(sessionId);
    this.acceptedPromptGenerationById.delete(sessionId);
    this.lastAccessById.delete(sessionId);
    const nextCatalog = removeRecord(this.state.catalog, sessionId);
    const catalogChanged = nextCatalog !== this.state.catalog;
    const selectionChanged = selectedSessionId !== this.state.selectedSessionId;
    let nextLoadErrors: ReadonlyMap<PiSessionId, PiRequestError> = this.state.sessionLoadErrorById;
    if (nextLoadErrors.has(sessionId)) {
      const cleared = new Map(nextLoadErrors);
      cleared.delete(sessionId);
      nextLoadErrors = cleared;
    }
    const loadErrorChanged = nextLoadErrors !== this.state.sessionLoadErrorById;
    if (!hadResident && wasDeleted && !catalogChanged && !selectionChanged && !loadErrorChanged) return false;
    this.state = {
      ...this.state,
      sessions,
      selectedSessionId,
      hydratedSessionIds: new Set(this.hydratedSessionIds),
      reducer: { bySession: nextBySession, lastSequence: nextLastSequence },
      catalog: nextCatalog,
      sessionLoadErrorById: nextLoadErrors,
    };
    const topics: string[] = [`session:${sessionId}`, TOPIC_CHROME];
    if (catalogChanged) topics.push(TOPIC_CATALOG);
    this.emit(topics);
    if (deletedPending != null) {
      this.emitPendingInputTransitions([{
        type: 'cleared',
        sessionId,
        directory: deletedDirectory,
        pending: null,
      }]);
    }
    return true;
  }
  /**
   * Authoritative `INVALID_SESSION` cleanup. Uses the normal shared deletion
   * commit (tombstone + transcript/catalog/persisted cleanup) and navigates
   * away: when the missing session was selected, selection falls through to
   * the next active session or clears when none remains. No per-session load
   * error is retained for the missing id; other load errors (including
   * `SESSION_IN_USE`) keep their error page via `failSessionLoad`. Buffered
   * live events collected while attaching the stream replay after the
   * tombstone lands so unrelated sessions survive in order while events for
   * the missing id are skipped wholesale. When the navigation lands on a
   * cold session, its hydrate is kicked off so the chat does not stall on
   * `focusPending`.
   */
  private handleInvalidSession(sessionId: PiSessionId, directory: string | undefined, expected: number, buffered: readonly PiSessionEvent[] = []): void {
    if (!sessionId || expected !== this.runtimeGeneration) return;
    const wasSelected = this.state.selectedSessionId === sessionId;
    this.commitDeletion(sessionId, directory);
    if (buffered.length > 0) {
      // The tombstone is already in place, so `commitEvents` skips the
      // missing session wholesale (including same-batch events) while
      // applying unrelated buffered events in order.
      this.commitEvents(buffered);
    }
    if (expected !== this.runtimeGeneration) return;
    if (!wasSelected) return;
    const nextSelectedSessionId = this.state.selectedSessionId;
    const nextFocusPending = nextSelectedSessionId && !this.hydratedSessionIds.has(nextSelectedSessionId);
    if (!!nextFocusPending !== this.state.focusPending) {
      this.state = { ...this.state, focusPending: !!nextFocusPending };
      this.emitChrome();
    }
    if (nextSelectedSessionId && !this.hydratedSessionIds.has(nextSelectedSessionId)) {
      void this.hydrate(nextSelectedSessionId, this.runtimeGeneration);
    }
  }
  /** Drop tombstoned sessions from an authoritative list response so a
   *  request that started before a committed deletion cannot resurrect the
   *  catalog row or re-enter the focused list. Tombstones are runtime-scoped
   *  and cleared on runtime switch, so a same-ID session on another runtime
   *  is unaffected. */
  private filterDeletedListItems(sessions: PiSessionListItem[]): PiSessionListItem[] {
    if (this.deletedSessionIds.size === 0) return sessions;
    return sessions.filter((item) => !this.deletedSessionIds.has(item.session.id));
  }
  private readonly cadence = new PiStreamCadence((events) => this.commitEvents(events));
  // Archive changes made elsewhere re-list the session's folder: a
  // `session.archive` event that disagrees with this client's row, or a send
  // to a session this client holds as archived (the server unarchives it;
  // this also covers servers whose daemon cannot publish `session.archive`).
  // Keyed by directory so a burst coalesces.
  private remoteSendRefreshDelayMs = 1_500;
  private readonly remoteSendRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Sessions this client unarchived for a send that has not answered yet,
  // so only that send rolls its own change back.
  private readonly sendUnarchiveTokenById = new Map<PiSessionId, number>();
  private sendUnarchiveCounter = 0;
  private readonly catalogCache: PiSessionCatalogCache;
  private unsubscribeRuntime: () => void;
  private uninstallSessionStreamEpochResolver: () => void;

  constructor(catalogCache: PiSessionCatalogCache = getPiSessionCatalogCache()) {
    this.catalogCache = catalogCache;
    this.state = initialSessionStoreState(this.readCachedCatalog(getRuntimeKey()));
    // Sends to a session on a project daemon carry that daemon's epoch.
    this.uninstallSessionStreamEpochResolver = setPiSessionStreamEpochResolver((runtimeKey, sessionId) => {
      if (runtimeKey !== getRuntimeKey()) return undefined;
      const stream = this.projectStreamBySession.get(sessionId);
      if (stream === undefined) return undefined;
      return this.projectStreamEpochs.get(stream) ?? null;
    });
    this.unsubscribeRuntime = subscribeRuntimeEndpointChanged((detail) => {
      if (detail.runtimeKey === detail.previousRuntimeKey) {
        this.reconnectAfterTransportSwitch();
        return;
      }
      this.resetForRuntime();
    });
  }

  /** Runtime generation. Stale after `clear()`/`dispose()`/`resetForRuntime()`/reconnect. */
  getRuntimeGeneration = (): number => this.runtimeGeneration;
  /** Directory-focus generation. Stale after a newer focusProject call replaces it. */
  getFocusGeneration = (): number => this.focusGeneration;
  /** True once the runtime-wide cluster is attached: either the stream
   *  is wired, or the runtime health probe + initial list already
   *  flipped `connection` to `'ready'`. Folder changes after this point
   *  route through `focusProject`, never `start`. */
  hasClusterAttached = (): boolean => this.stream !== null || this.state.connection === 'ready';

  getState = () => this.state;
  /**
   * Subscribe to store commits. Production hooks must pass an explicit
   * topic so a token delta in one session does not wake every chat
   * transcript selector; tests and legacy callers may omit the topic to
   * receive every commit (broadcast).
   */
  subscribe = (listener: Listener, topic: string = TOPIC_BROADCAST): (() => void) => {
    let set = this.listenersByTopic.get(topic);
    if (!set) {
      set = new Set();
      this.listenersByTopic.set(topic, set);
    }
    set.add(listener);
    return () => {
      const bucket = this.listenersByTopic.get(topic);
      if (bucket) bucket.delete(listener);
    };
  };
  /** Live pending-input transition listeners (see `PendingInputTransition`).
   *  Cleared on runtime reset/switch alongside every other runtime-scoped map. */
  private pendingInputTransitionListeners = new Set<PendingInputTransitionListener>();
  private extensionSurfaceDismissListeners = new Set<ExtensionSurfaceDismissListener>();
  /** Hears surfaces this tab held end (UI side effects such as toasts). */
  subscribeExtensionSurfaceDismissals = (listener: ExtensionSurfaceDismissListener): (() => void) => {
    this.extensionSurfaceDismissListeners.add(listener);
    return () => {
      this.extensionSurfaceDismissListeners.delete(listener);
    };
  };
  /** Session id -> directory for sessions whose latest emitted transition
   *  is `opened`. A catalog row can
   *  drop out (a directory listing that no longer includes it) while its
   *  alert is still up; the live `null` that follows changes no row, so this
   *  map is how the store still closes out what it opened. Cleared on
   *  runtime reset. */
  private openedPendingInputById = new Map<PiSessionId, string>();
  /**
   * Subscribe to live pending-input `opened`/`cleared` transitions.
   * Fires only for the LIVE `session.input` event path (and row deletion),
   * never for list fetches, snapshots, or details — plus one `cleared` per
   * needing session on a verified stream-epoch change (see
   * `resetForEpochChange`).
   * Returns an unsubscribe function.
   */
  subscribePendingInputTransitions = (
    listener: PendingInputTransitionListener,
  ): (() => void) => {
    this.pendingInputTransitionListeners.add(listener);
    return () => {
      this.pendingInputTransitionListeners.delete(listener);
    };
  };
  private draftListeners = new Set<DraftEventListener>();
  subscribeDraftEvents = (listener: DraftEventListener): (() => void) => {
    this.draftListeners.add(listener);
    return () => {
      this.draftListeners.delete(listener);
    };
  };
  // Highest sequence seen on a draft event in the current stream epoch.
  // Draft events share the daemon's global sequence and replay log but never
  // reach the reducer, so they move no reducer cursor and a reconnect may
  // replay them: one at or below this was already heard and is dropped. The
  // stream cursor itself is left to the reducer, so a draft event can never
  // make a reconnect skip a session event still buffered or queued here.
  private draftSequence = -1;
  private emitDraftEvent(event: PiSessionEvent): void {
    // Only the current daemon lifetime's drafts exist; an older epoch's
    // frame describes a runtime that is already gone.
    if (this.streamEpoch !== null && event.streamEpoch !== this.streamEpoch) return;
    if (this.streamEpoch !== null && Number.isSafeInteger(event.sequence)) {
      if (event.sequence <= this.draftSequence) return;
      this.draftSequence = event.sequence;
    }
    for (const listener of [...this.draftListeners]) {
      try {
        listener.onEvent(event);
      } catch (error) {
        console.error('[pi-session-store] draft listener failed', error);
      }
    }
  }
  private emitDraftReset(): void {
    this.draftSequence = -1;
    for (const listener of [...this.draftListeners]) {
      try {
        listener.onReset();
      } catch (error) {
        console.error('[pi-session-store] draft listener failed', error);
      }
    }
  }
  private openRequestListeners = new Set<OpenRequestListener>();
  subscribeOpenRequests = (listener: OpenRequestListener): (() => void) => {
    this.openRequestListeners.add(listener);
    return () => {
      this.openRequestListeners.delete(listener);
    };
  };
  private emitOpenRequest(event: PiSessionOpenUrlEvent): void {
    for (const listener of [...this.openRequestListeners]) {
      try {
        listener(event);
      } catch (error) {
        console.error('[pi-session-store] open-request listener failed', error);
      }
    }
  }
  private emitPendingInputTransitions(transitions: readonly PendingInputTransition[]): void {
    for (const transition of transitions) {
      if (transition.type === 'opened') this.openedPendingInputById.set(transition.sessionId, transition.directory);
      else this.openedPendingInputById.delete(transition.sessionId);
    }
    if (transitions.length === 0 || this.pendingInputTransitionListeners.size === 0) return;
    for (const listener of [...this.pendingInputTransitionListeners]) {
      for (const transition of transitions) {
        try {
          listener(transition);
        } catch (error) {
          console.error('[pi-session-store] pending-input listener failed', error);
        }
      }
    }
  };
  private resetLiveRuntimeState(): void {
    this.providerRefreshRevisionByDirectory.clear();
    this.deletedSessionIds.clear();
    this.runtimeGeneration += 1;
    this.focusGeneration += 1;
    this.pendingFocus = null;
    this.pendingPreferredSessionId = null;
    this.userSelection = null;
    this.hydratedSessionIds.clear();
    this.activityPhaseById.clear();
    this.pendingPromptById.clear();
    this.promptGenerationById.clear();
    this.acceptedPromptGenerationById.clear();
    this.lastAccessById.clear();
    this.lastAccessClock = 0;
    this.lastSelectedByDirectory.clear();
    this.directoryRefreshGenerationByDirectory.clear();
    for (const timer of this.remoteSendRefreshTimers.values()) clearTimeout(timer);
    this.remoteSendRefreshTimers.clear();
    this.sendUnarchiveTokenById.clear();
    // The outgoing runtime's daemon (and its stream lifetime) no longer
    // applies; the incoming runtime establishes a fresh epoch.
    this.streamEpoch = null;
    this.retiredStreamEpochs.clear();
    this.projectStreamEpochs.clear();
    this.projectStreamBySession.clear();
    this.sessionOwnerChangedAt.clear();
    this.sessionOwnerUnknown.clear();
    this.projectEventCursor = undefined;
    this.lifecycleSequenceById.clear();
    this.pendingInputSequenceById.clear();
    this.openedPendingInputById.clear();
    this.pendingInputUnsupported = false;
    this.pendingInputFetchInFlight = null;
    this.pendingInputRefetchRequested = false;
    this.pendingMetadataBackfillAttempted.clear();
    this.clearSyncRecovery();
    this.evictionScheduled = false;
    this.restoringTranscriptById.clear();
    this.hydrateInflightById.clear();
    this.historyInflightById.clear();
    // The outgoing runtime's daemon (and its stream lifetime) no longer
    // applies; the incoming runtime establishes a fresh epoch. Its
    // prefetched transcript must not survive the switch either.
    this.clearTranscriptPrefetch();
    this.cadence.dispose();
    this.stream?.dispose();
    this.stream = null;
    this.streamGeneration += 1;
    this.streamReadyRevision += 1;
  }
  /** Raise frozen ordering baselines from an authoritative directory snapshot.
   *  Monotonic: live ranks are never demoted. */
  private raiseOrderingBaselinesForDirectory(directory: string): void {
    const normalized = normalizePath(directory);
    if (!normalized) return;
    const ids = this.state.catalog.byDirectory.get(normalized);
    if (!ids || ids.length === 0) return;
    const sessions = [];
    for (const id of ids) {
      const record = this.state.catalog.byId.get(id);
      if (!record || record.archived) continue;
      sessions.push(liveSessionRecordToUiSession(record));
    }
    if (sessions.length > 0) raiseSessionOrderingBaselines(sessions);
  }

  private recordClusterConnectionChange(nextConnection: PiConnectionState, error?: PiRequestError | null): void {
    if (this.state.connection !== nextConnection) {
      recordMobileDiagnostic('pi-connection', {
        code: nextConnection,
        detail: (nextConnection === 'error' || nextConnection === 'unavailable') && error ? error.code : undefined,
      });
    }
  }

  dispose = () => {
    this.catalogCache.flush();
    this.resetLiveRuntimeState();
    this.unsubscribeRuntime();
    this.uninstallSessionStreamEpochResolver();
    clearAllRevertNavigations();
    this.navigationGenerationById.clear();
    this.navigationCounter = 0;
    // Broadcast the reset so any mounted consumer sees the empty state
    // before the listener sets are torn down.
    const initial = initialSessionStoreState();
    this.recordClusterConnectionChange(initial.connection);
    this.state = initial;
    this.emitBroadcast();
    this.listenersByTopic.clear();
  };
  setShowArchived = (showArchived: boolean) => {
    if (showArchived === this.state.showArchived) return;
    this.state = { ...this.state, showArchived };
    this.emitChrome();
  };
  clearError = () => {
    if (!this.state.error) return;
    this.state = { ...this.state, error: null };
    this.emitChrome();
  };
  reportError = (error: unknown) => {
    const reported = asError(error);
    this.recordClusterConnectionChange('error', reported);
    this.state = { ...this.state, error: reported, connection: 'error' };
    this.emitChrome();
    this.ensureConnectionRecovery(reported);
  };
  /**
   * Keep a transport-owned backoff loop alive even when the first runtime
   * probe failed before the cluster could attach its normal event stream.
   * Once the SSE endpoint accepts a connection, restart authoritative
   * bootstrap instead of treating the stream itself as session state.
   */
  private ensureConnectionRecovery(error: PiRequestError) {
    if (this.stream || !RECOVERABLE_CONNECTION_CODES.has(error.code)) return;
    const expected = this.runtimeGeneration;
    const runtimeKey = getRuntimeKey();
    const streamGeneration = this.streamGeneration + 1;
    this.streamGeneration = streamGeneration;
    const fromSequence = this.streamCursor();
    let recoveryStream: PiStreamHandle | null = null;
    let restartTimer: ReturnType<typeof setTimeout> | undefined;
    const isCurrentRecovery = () => expected === this.runtimeGeneration
      && runtimeKey === getRuntimeKey()
      && streamGeneration === this.streamGeneration
      && this.stream === recoveryStream;
    recoveryStream = createPiEventStream({
      onEvent: () => {},
      onAuthRequired: () => this.handleStreamAuthRequired(),
      // The server holds this stream open until its daemon is ready. When it
      // closes instead, the daemon start may have failed: re-probe so a real
      // failure replaces DAEMON_STARTING rather than hiding behind it.
      onDisconnect: () => {
        if (isCurrentRecovery()) void this.recheckDaemonStarting(isCurrentRecovery);
      },
      onReconnect: () => {
        clearTimeout(restartTimer);
        const restart = () => {
          if (!isCurrentRecovery()) return;
          this.recoveryRestarts += 1;
          recoveryStream?.dispose();
          this.stream = null;
          this.streamGeneration += 1;
          this.streamReadyRevision += 1;
          const { directory, selectedSessionId } = this.state;
          void this.start({
            ...(directory ? { directory } : {}),
            ...(selectedSessionId ? { sessionId: selectedSessionId } : {}),
          });
        };
        // The stream opens whenever the server runs, even if the request that
        // failed always fails. Without a wait that restarts in a tight loop.
        if (this.recoveryRestarts === 0) restart();
        else restartTimer = setTimeout(restart, Math.min(1_000 * 2 ** (this.recoveryRestarts - 1), 30_000));
      },
    }, {
      ...(fromSequence !== undefined ? { fromSequence } : {}),
      runtimeKey,
    });
    this.stream = recoveryStream;
  }
  /** Restarts in a row that ended in another failure. */
  private recoveryRestarts = 0;
  private daemonStartingRecheckInFlight = false;
  /** While the cluster reports DAEMON_STARTING, ask health again and adopt
   *  any other failure it reports. A ready answer changes nothing here: the
   *  recovery stream's next connection restarts bootstrap. */
  private async recheckDaemonStarting(isCurrent: () => boolean): Promise<void> {
    const reportsStarting = () => this.state.connection === 'error' && this.state.error?.code === 'DAEMON_STARTING';
    if (this.daemonStartingRecheckInFlight || !reportsStarting()) return;
    this.daemonStartingRecheckInFlight = true;
    try {
      const health = await piClient.health({ runtimeKey: getRuntimeKey() });
      if (health.state === 'ready' || !isCurrent() || !reportsStarting()) return;
      const code = health.error?.code ?? 'DAEMON_UNAVAILABLE';
      if (code === 'DAEMON_STARTING') return;
      this.reportError(new PiRequestError(code, health.error?.message));
    } catch (error) {
      if (isCurrent() && reportsStarting()) this.reportError(error);
    } finally {
      this.daemonStartingRecheckInFlight = false;
    }
  }
  /** A known authorization failure (401/403) stopped the stream's retry
   *  loop. Surface the existing auth flow (the mounted gate re-checks the
   *  session and shows its unlock screen) without clearing any local work:
   *  transcripts, drafts, and optimistic state all survive the report. */
  private handleStreamAuthRequired(): void {
    this.reportError(new PiRequestError('DAEMON_AUTH_FAILED', 'The Pi runtime rejected the client authorization.'));
    notifyRuntimeAuthExpired();
  }
  /**
   * A single session could not be hydrated. The cluster stays `ready` so
   * other chats keep working; `focusPending` clears so AppEffects can
   * settle and ChatContainer can leave the logo for the error block.
   */
  private failSessionLoad(sessionId: string, error: PiRequestError) {
    const nextErrors = new Map(this.state.sessionLoadErrorById);
    nextErrors.set(sessionId, error);
    const selectedFailed = this.state.selectedSessionId === sessionId;
    this.state = {
      ...this.state,
      sessionLoadErrorById: nextErrors,
      focusPending: selectedFailed ? false : this.state.focusPending,
    };
    this.emitChrome();
  }
  private clearSessionLoadError(sessionId: string) {
    if (!this.state.sessionLoadErrorById.has(sessionId)) return;
    const nextErrors = new Map(this.state.sessionLoadErrorById);
    nextErrors.delete(sessionId);
    this.state = { ...this.state, sessionLoadErrorById: nextErrors };
    this.emitChrome();
  }
  clear = () => {
    this.resetLiveRuntimeState();
    this.recordClusterConnectionChange('ready');
    this.state = { ...initialSessionStoreState(), connection: 'ready' };
    clearAllRevertNavigations();
    this.navigationGenerationById.clear();
    this.navigationCounter = 0;
    // Broadcast the empty state so mounted UI hears the reset; listener
    // sets stay intact so the cluster can be rebuilt without resubscribing.
    this.emitBroadcast();
  };

  // Catalog refresh — per-directory listings populate `state.catalog` with
  // metadata for every known session. Failures preserve prior rows and flip
  // the directory's `listStatusByDirectory` entry to `'failed'`; other
  // directories are untouched. The at-most-2 in-flight scheduler lives in
  // `pi-session-catalog.ts` and is owned by the catalog (`PiSessionStore` is
  // the single mutation authority).

  /**
   * Per-session ordering check for a pending-input observation. Accepts
   * only sequences not older than the newest accepted observation for the
   * session and records the new floor. Mirrors the `live` ordering gate;
   * every source (list rows, `session.input` events, snapshots, details,
   * the global list) funnels through here.
   */
  private acceptPendingInputSequence(sessionId: PiSessionId, sequence: number): boolean {
    if (!Number.isSafeInteger(sequence) || sequence < 0) return false;
    if (sequence < (this.pendingInputSequenceById.get(sessionId) ?? -1)) return false;
    this.pendingInputSequenceById.set(sessionId, sequence);
    return true;
  }

  /**
   * Commit a `GET /api/pi/sessions/pending-input` response: entries set
   * pending, absent non-null rows clear to `null` when the response
   * sequence covers them, and unknown sessions gain stub rows. The whole
   * response is rejected when its epoch differs from the established one.
   * Unlike per-directory list rows this commit does not require an attached
   * stream: the endpoint is itself the authoritative global source and is
   * re-fetched on every recovery, so staleness self-heals.
   */
  private applyPendingInputList(response: PiPendingInputListResponse): void {
    // A response from a previous daemon process predates the current stream
    // epoch; drop it like a stale list so prior rows survive with a retry path.
    // Main entries are checked against the main epoch inside the catalog
    // commit; each project daemon's entries against that stream's epoch.
    const nextCatalog = applyPendingInputListToCatalog(this.state.catalog, response, {
      acceptPendingInputObservation: (sessionId, sequence, stream) => (
        this.bindObservationStream(sessionId, stream) && this.acceptPendingInputSequence(sessionId, sequence)
      ),
      streamEpoch: this.streamEpoch,
      acceptProjectStreamEpoch: (stream, epoch) => this.isStreamEpochCurrent(stream, epoch),
      streamOf: (sessionId) => this.projectStreamBySession.get(sessionId),
    });
    if (nextCatalog !== this.state.catalog) {
      this.state = { ...this.state, catalog: nextCatalog };
      this.emit([TOPIC_CATALOG]);
    }
    this.requestNeedingSessionMetadataBackfill(response.sessions.map((entry) => entry.sessionId));
  }

  /**
   * Demand-fetch authoritative metadata for untitled sessions needing input
   * whose catalog row still lacks a `messageCount`. Such rows were learned from a
   * pending-input stub (live event or global list) on a directory this
   * device never listed — e.g. a session another device created via an
   * extension command — so toasts and the other-sessions strip would fall
   * back to "Untitled session" while listed surfaces show "Awaiting first
   * prompt" for the same session. One targeted `ensureHydrated` per session
   * per runtime lifetime (a failed read may retry on a later trigger) backfills the detail's total; the hydrate commit
   * adopts it and later lists, hydrates, and recovery converge afterwards.
   * Never selects or focuses: the fetch is metadata-only backfill.
   */
  private requestNeedingSessionMetadataBackfill(sessionIds: readonly PiSessionId[]): void {
    for (const sessionId of sessionIds) {
      if (!sessionId || this.pendingMetadataBackfillAttempted.has(sessionId)) continue;
      const record = this.state.catalog.byId.get(sessionId);
      if (!record || record.pendingInput == null) continue;
      // A titled row displays its title regardless of the count; only an
      // untitled row needs the count to pick its fallback label.
      if (record.title.trim()) continue;
      if (typeof record.messageCount === 'number') continue;
      if (this.hydratedSessionIds.has(sessionId)) continue;
      if (this.hydrateInflightById.has(sessionId)) continue;
      if (this.isDeleted(sessionId)) continue;
      this.pendingMetadataBackfillAttempted.add(sessionId);
      // `hydrate` records a failed read instead of rejecting, so check the
      // outcome: a read that did not hydrate releases the attempt and the
      // next live event or list response retries it. The failure path never
      // re-triggers the backfill, so this cannot loop.
      void this.ensureHydrated(sessionId).then(() => {
        if (!this.hydratedSessionIds.has(sessionId)) this.pendingMetadataBackfillAttempted.delete(sessionId);
      }, () => {
        this.pendingMetadataBackfillAttempted.delete(sessionId);
      });
    }
  }

  /**
   * Fetch the global pending-input list without blocking the caller.
   * Failure keeps prior/unknown state and is retried on the next
   * recovery/reconnect trigger; it never marks anything as
   * authoritative-empty. A 404 (older server) disables the feature for this
   * runtime until a runtime switch clears the flag. No polling: callers are
   * bootstrap, recovery, and reconnect only.
   */
  private refreshPendingInputList(): void {
    if (this.pendingInputUnsupported) return;
    if (this.pendingInputFetchInFlight) {
      this.pendingInputRefetchRequested = true;
      return;
    }
    // Only once the stream epoch is established: earlier responses cannot
    // be ordered against the daemon's sequence space.
    if (this.streamEpoch === null) return;
    const expected = this.runtimeGeneration;
    const runtimeKey = getRuntimeKey();
    const task = piClient.listPendingInput({ runtimeKey }).then(
      (response) => {
        if (expected !== this.runtimeGeneration || runtimeKey !== getRuntimeKey()) return;
        this.applyPendingInputList(response);
      },
      (error) => {
        if (expected !== this.runtimeGeneration || runtimeKey !== getRuntimeKey()) return;
        if (error instanceof PiRequestError && error.status === 404) {
          this.pendingInputUnsupported = true;
        }
        // Any other failure keeps prior/unknown state; the next
        // recovery/reconnect trigger retries.
      },
    ).finally(() => {
      if (this.pendingInputFetchInFlight !== task) return;
      this.pendingInputFetchInFlight = null;
      if (this.pendingInputRefetchRequested) {
        this.pendingInputRefetchRequested = false;
        this.refreshPendingInputList();
      }
    });
    this.pendingInputFetchInFlight = task;
  }

  /**
   * Adopt a session detail's `inputState` into a catalog under construction,
   * ordered by the detail's `lastSequence`. Absent means unknown (older
   * server) and keeps the current value. Callers already rejected
   * stale-epoch details via `isResponseEpochCurrent`.
   */
  private adoptDetailPendingInput(
    catalog: PiSessionCatalogState,
    sessionId: PiSessionId,
    directory: string,
    inputState: { pending: PiPendingInputSummary | null } | undefined,
    sequence: number,
  ): PiSessionCatalogState {
    if (!inputState) return catalog;
    if (!this.acceptPendingInputSequence(sessionId, sequence)) return catalog;
    return applyPendingInputObservation(catalog, sessionId, directory, inputState.pending, sequence);
  }

  /**
   * Refresh the catalog for a single directory. A successful list replaces
   * that directory's membership; other directories are untouched. Failure
   * keeps the prior catalog rows for the directory and marks it `'failed'`,
   * so the sidebar / archive pages can still render the directory with its
   * last known state — failure is not empty success.
   */
  async refreshDirectoryCatalog(directory: string): Promise<{ ok: true } | { ok: false; error: PiRequestError }> {
    const normalized = normalizePath(directory);
    if (!normalized) return { ok: false, error: asError(new PiRequestError('INVALID_ARGUMENT', 'directory is required')) };
    const runtimeKey = getRuntimeKey();
    // Per-directory generation. A newer call to `refreshDirectoryCatalog`
    // for the same directory bumps the generation and a slow completion
    // from the previous call commits nothing. This keeps a stale RPC
    // from clobbering a fresher snapshot while the scheduler still
    // permits up to two listings in flight at once.
    const generation = (this.directoryRefreshGenerationByDirectory.get(normalized) ?? 0) + 1;
    this.directoryRefreshGenerationByDirectory.set(normalized, generation);
    const startedRuntimeGeneration = this.runtimeGeneration;
    // Baseline snapshot for mutation reconciliation: every catalog mutation
    // that commits after this line (rename/archive/remove/create/detail
    // upserts/stream-event metadata) is newer than the listing and must
    // survive it per session. Held in this operation's closure, so its
    // lifetime is exactly the RPC duration.
    const baseline = this.state.catalog;
    const nextLoadingCatalog = markDirectoryLoading(this.state.catalog, normalized);
    if (nextLoadingCatalog !== this.state.catalog) {
      this.state = {
        ...this.state,
        catalog: nextLoadingCatalog,
      };
      this.emit([TOPIC_CATALOG]);
    }
    try {
      const result = await piClient.listSessions({ directory: normalized, runtimeKey });
      // Three guards, in order: stale per-directory generation, runtime
      // switch, runtime-key drift.
      if (this.directoryRefreshGenerationByDirectory.get(normalized) !== generation) return { ok: true };
      if (startedRuntimeGeneration !== this.runtimeGeneration) return { ok: true };
      if (runtimeKey !== getRuntimeKey()) return { ok: true };
      // A response generated by a previous daemon process predates the
      // current stream epoch; treat it like a transient list failure so
      // prior rows survive and the directory keeps its retry path.
      if (!this.isListResponseCurrent(result)) {
        throw new PiRequestError('DAEMON_REQUEST_FAILED', 'Session list predates the current stream epoch');
      }
      const listedSessions = this.filterDeletedListItems(result.sessions);
      const listGates = this.createDirectoryListGates(result);
      const nextCatalog = applyDirectoryListWithReconciliation(baseline, this.state.catalog, normalized, listedSessions, Date.now(), this.deletedSessionIds, listGates.options);
      if (nextCatalog !== this.state.catalog) {
        this.state = { ...this.state, catalog: nextCatalog };
        listGates.commit(listedSessions);
        this.emit([TOPIC_CATALOG]);
        this.raiseOrderingBaselinesForDirectory(normalized);
      } else {
        listGates.commit(listedSessions);
      }
      return { ok: true };
    } catch (error) {
      if (this.directoryRefreshGenerationByDirectory.get(normalized) !== generation) return { ok: true };
      if (startedRuntimeGeneration !== this.runtimeGeneration) return { ok: true };
      if (runtimeKey !== getRuntimeKey()) return { ok: true };
      const requestError = asError(error);
      const failedCatalog = markDirectoryFailed(this.state.catalog, normalized);
      const focusedDirectory = normalizePath(this.state.directory) === normalized;
      const topics: string[] = [];
      if (failedCatalog !== this.state.catalog) {
        this.state = { ...this.state, catalog: failedCatalog };
        topics.push(TOPIC_CATALOG);
      }
      if (focusedDirectory) {
        this.state = { ...this.state, error: requestError };
        topics.push(TOPIC_CHROME);
      }
      if (topics.length > 0) this.emit(topics);
      return { ok: false, error: requestError };
    }
  }

  /**
   * Refresh the catalog for many directories concurrently. Schedules at
   * most two listings in flight at any moment. Each directory's success/failure
   * is independent; a failed directory does not affect the others.
   */
  async refreshAllDirectoryCatalogs(directories: Iterable<string>): Promise<void> {
    const ordered = [...new Set(directories)].map((directory) => normalizePath(directory)).filter((directory): directory is string => Boolean(directory));
    if (ordered.length === 0) return;
    const generation = this.runtimeGeneration;
    const joined: Promise<void>[] = [];
    const owned: string[] = [];
    const settle = new Map<string, () => void>();
    const ownedPromises = new Map<string, Promise<void>>();
    for (const directory of ordered) {
      const key = `${generation}\0${directory}`;
      const pending = this.pendingCatalogPassByKey.get(key);
      if (pending) {
        joined.push(pending);
        continue;
      }
      owned.push(directory);
      const promise = new Promise<void>((resolve) => settle.set(directory, resolve));
      ownedPromises.set(directory, promise);
      this.pendingCatalogPassByKey.set(key, promise);
    }
    const run = mapDirectoriesWithRefreshSlot(owned, async (directory) => {
      const key = `${generation}\0${directory}`;
      try {
        return await this.refreshDirectoryCatalog(directory);
      } finally {
        if (this.pendingCatalogPassByKey.get(key) === ownedPromises.get(directory)) {
          this.pendingCatalogPassByKey.delete(key);
        }
        settle.get(directory)?.();
      }
    });
    try {
      await Promise.all([run, ...joined]);
    } finally {
      // A pass that ends early must not strand joiners on directories it
      // never started.
      for (const directory of owned) {
        const key = `${generation}\0${directory}`;
        if (this.pendingCatalogPassByKey.get(key) === ownedPromises.get(directory)) {
          this.pendingCatalogPassByKey.delete(key);
        }
        settle.get(directory)?.();
      }
    }
  }

  async start(options: {
    directory?: string | null;
    sessionId?: PiSessionId | null;
    /** Whether `directory` is authoritative for this session. Set false for
     *  persisted startup hints that must be revalidated against the runtime. */
    sessionDirectoryKnown?: boolean;
  } = {}): Promise<void> {
    // Once the cluster is attached on this runtime (or has reached
    // `connection: 'ready'` even before the stream handle is assigned),
    // any further folder change is a focus change — it must NEVER
    // re-bootstrap, dispose the stream, or bump `runtimeGeneration`. The
    // stream has its own reconnect lifecycle; first-attach must keep its
    // own `connection: 'loading'` while the SSE plug is in flight, but
    // the moment that gate lifts a project click takes the focus path.
    if (
      this.hasClusterAttached()
      && this.state.connection !== 'error'
      && this.state.connection !== 'unavailable'
    ) {
      await this.focusProject(options.directory ?? null, options.sessionId ?? null);
      return;
    }
    try {
      const requestedDirectory = typeof options.directory === 'string' && options.directory.trim() ? options.directory : null;
      // A caller-provided authoritative cwd is enough to attach. `open` lists
      // that folder, hydrates the id once, and only then `getSession`s if the
      // id lives elsewhere. Persisted startup directories are different: the
      // connected host may have moved or may use another filesystem, so find
      // the session without scoping the lookup to that stale hint.
      const mustValidateSessionDirectory = Boolean(options.sessionId && options.sessionDirectoryKnown === false);
      if (requestedDirectory && !mustValidateSessionDirectory) {
        await this.open(requestedDirectory, options.sessionId);
        return;
      }
      if (options.sessionId && (!options.sessionDirectoryKnown || mustValidateSessionDirectory)) {
        try {
          const detail = await piClient.getSession(options.sessionId, {
            ...(mustValidateSessionDirectory ? {} : { directory: requestedDirectory ?? undefined }),
            runtimeKey: getRuntimeKey(),
          });
          if (detail?.session?.directory) {
            await this.open(detail.session.directory, options.sessionId, detail);
            return;
          }
        } catch {
          // Session lookup failed, fall through to a current project without
          // carrying an unverified persisted session id into that directory.
        }
      }
      const fallbackSessionId = mustValidateSessionDirectory ? undefined : options.sessionId;
      if (requestedDirectory) {
        await this.open(requestedDirectory, fallbackSessionId);
        return;
      }
      const projects = await piClient.listProjects({ runtimeKey: getRuntimeKey() });
      const directory = projects.projects.find((project) => project.selected)?.directory ?? projects.projects[0]?.directory;
      if (!directory) {
        await this.connectWithoutProject();
        return;
      }
      await this.open(directory, fallbackSessionId);
    } catch (error) { this.reportError(error); }
  }

  /**
   * Probe the daemon and mark the cluster connected without adopting a
   * filesystem cwd as the visible project. Used on first launch / when the
   * PiChamber project list is empty so chrome is not stuck on `loading`.
   */
  async connectWithoutProject(): Promise<void> {
    if (
      this.hasClusterAttached()
      && this.state.connection !== 'error'
      && this.state.connection !== 'unavailable'
    ) {
      await this.focusProject(null, null);
      return;
    }
    const expected = ++this.runtimeGeneration;
    this.focusGeneration = expected;
    this.pendingFocus = null;
    this.pendingPreferredSessionId = null;
    // No session is in flight here, so no prefetch may survive either.
    this.clearTranscriptPrefetch();
    this.recordClusterConnectionChange('loading');
    this.state = {
      ...this.state,
      directory: null,
      sessions: [],
      selectedSessionId: null,
      connection: 'loading',
      sessionsListStatus: 'idle',
      focusPending: false,
      error: null,
    };
    this.emitChrome();
    try {
      const health = await piClient.health({ runtimeKey: getRuntimeKey() });
      if (expected !== this.runtimeGeneration) return;
      if (health.state !== 'ready') {
        throw new PiRequestError(health.error?.code ?? 'DAEMON_UNAVAILABLE', health.error?.message);
      }
      const healthEpoch = (health as { streamEpoch?: string }).streamEpoch;
      if (typeof healthEpoch === 'string' && healthEpoch.length > 0 && this.streamEpoch !== null && healthEpoch !== this.streamEpoch) {
        this.applyVerifiedEpochChange(healthEpoch);
      } else {
        this.adoptStreamEpoch(healthEpoch);
      }
      this.recordClusterConnectionChange('ready');
      this.state = {
        ...this.state,
        directory: null,
        sessions: [],
        selectedSessionId: null,
        connection: 'ready',
        sessionsListStatus: 'idle',
        focusPending: false,
        error: null,
      };
      this.attachClusterStream(expected, getRuntimeKey());
      this.emit([TOPIC_CHROME, TOPIC_CATALOG]);
      // The epoch is established; pull the global pending-input list once
      // for bootstrap. Non-blocking and never authoritative-empty.
      this.refreshPendingInputList();
    } catch (error) {
      if (expected === this.runtimeGeneration) this.reportError(error);
    }
  }

  /**
   * Attach the runtime's event stream with no session selected. The daemon
   * delivers every session's live events to every subscriber (the session
   * id only scopes replay and the attach snapshot), so this is the same
   * traffic a focused page already receives. It keeps sidebar lifecycle,
   * titles, and membership live while no folder is focused, and lets list
   * live status be adopted because events can settle it. The transport owns
   * reconnects; a verified epoch change goes through the shared reset. A
   * later session hydrate reuses this stream instead of bootstrapping one.
   */
  private attachClusterStream(expected: number, runtimeKey: string): void {
    if (this.stream || expected !== this.runtimeGeneration) return;
    const streamGeneration = this.streamGeneration + 1;
    this.streamGeneration = streamGeneration;
    const isCurrent = () => expected === this.runtimeGeneration
      && runtimeKey === getRuntimeKey()
      && streamGeneration === this.streamGeneration;
    const fromSequence = this.streamEpoch ? this.streamCursor() : undefined;
    this.stream = createPiEventStream({
      onEvent: (event) => {
        if (isCurrent()) this.apply(event);
      },
      onReconnect: () => this.markStreamReconnected(expected, runtimeKey, streamGeneration),
      onEpochChange: (epoch) => {
        if (isCurrent()) this.handleVerifiedEpochChange(epoch);
      },
      onAuthRequired: () => {
        if (isCurrent()) this.handleStreamAuthRequired();
      },
    }, {
      ...(this.streamEpoch ? { streamEpoch: this.streamEpoch } : {}),
      ...(fromSequence !== undefined ? { fromSequence } : {}),
      ...(this.projectEventCursor ? { cursor: this.projectEventCursor } : {}),
      runtimeKey,
    });
  }

  /** Switch the sidebar/create flow's directory pointer and that folder's
   *  session list without touching the live event stream or the resident
   *  session cluster. While the list is in flight, `focusPending` is true
   *  and `sessionsListStatus` is `'loading'`; the chat uses those flags to
   *  keep its existing view visible and the sidebar empty, so a folder
   *  switch cannot flash the bare `ChatEmptyState`.
   *
   *  If the preferred id is already in `hydratedSessionIds` (warm
   *  folder), we select it immediately and run the list in the background
   *  — the user sees their remembered session with no loader. If the list
   *  fails after the single automatic retry, status flips to `'failed'`
   *  but the cluster, the stream, and other folders' transcripts all
   *  survive; the chat's "Try again" re-runs `focusProject`.
   */
  async focusProject(directory: string | null, preferredSessionId?: PiSessionId | null): Promise<void> {
    const nextDirectory = typeof directory === 'string' && directory.trim() ? directory.trim() : null;
    const sameDirectory = normalizePath(nextDirectory) === normalizePath(this.state.directory);
    const desiredSessionId = preferredSessionId ?? null;
    if (sameDirectory) {
      if (!desiredSessionId || desiredSessionId === this.state.selectedSessionId) return;
      await this.select(desiredSessionId);
      return;
    }
    if (!nextDirectory) {
      // Clearing the focus without bringing down the cluster would leave the
      // sidebar list empty while background runs keep streaming. Surface the
      // focus pointer as null but keep the cluster untouched so a later
      // focus does not need to re-attach anything.
      this.state = {
        ...this.state,
        directory: null,
        sessions: [],
        sessionsListStatus: 'idle',
        focusPending: false,
        error: null,
      };
      this.emitChrome();
      return;
    }
    // Warm path: the preferred session is already hydrated. Select it
    // immediately and let the list resolve in the background so the chat
    // skips the loader on a known-good folder switch. The cluster pointer
    // and `sessionsListStatus` still update so the sidebar catches up.
    const expected = ++this.focusGeneration;
    const selectionAtStart = this.selectionRevision;
    this.pendingFocus = { directory: nextDirectory, expected, preferredSessionId: desiredSessionId };
    this.pendingPreferredSessionId = desiredSessionId;
    // Folder focus never consumes the first-attach prefetch: an entry
    // from a previous `open()` generation belongs to another attach and
    // must not survive the focus change.
    this.clearTranscriptPrefetch();
    const warmAlready = !!desiredSessionId && this.hydratedSessionIds.has(desiredSessionId);
    this.state = {
      ...this.state,
      directory: nextDirectory,
      sessions: [],
      selectedSessionId: warmAlready ? desiredSessionId : (desiredSessionId ?? null),
      sessionsListStatus: 'loading',
      focusPending: !warmAlready,
      error: null,
    };
    this.emitChrome();
    if (warmAlready) {
      this.touchLastAccess(desiredSessionId as PiSessionId);
    }
    await this.resolveFocus(expected, nextDirectory, selectionAtStart);
  }

  private async resolveFocus(expected: number, directory: string, selectionAtStart: number): Promise<void> {
    const runtimeKey = getRuntimeKey();
    const startedRuntimeGeneration = this.runtimeGeneration;
    const baseline = this.state.catalog;
    let desiredSessionId = this.pendingPreferredSessionId;
    let resolvedDirectory = directory;
    try {
      try {
        const selected = await piClient.selectProject(directory, { runtimeKey });
        if (expected !== this.focusGeneration || startedRuntimeGeneration !== this.runtimeGeneration) return;
        resolvedDirectory = selected.directory;
        if (normalizePath(resolvedDirectory) !== normalizePath(this.state.directory)) {
          this.state = { ...this.state, directory: resolvedDirectory };
          this.emitChrome();
        }
      } catch (error) {
        // Transient selectProject failures are retried once. A persistent
        // failure becomes a `'failed'` focus slice and `state.error` —
        // never a cluster-wide `connection: 'error'`.
        if (!this.shouldRetryFocusError(error)) throw error;
        await delayBeforeRetry();
        if (expected !== this.focusGeneration || startedRuntimeGeneration !== this.runtimeGeneration) return;
        const selectedRetry = await piClient.selectProject(directory, { runtimeKey });
        resolvedDirectory = selectedRetry.directory;
        if (normalizePath(resolvedDirectory) !== normalizePath(this.state.directory)) {
          this.state = { ...this.state, directory: resolvedDirectory };
          this.emitChrome();
        }
      }
      const result = await this.fetchFocusListWithRetry(resolvedDirectory, expected, startedRuntimeGeneration, runtimeKey);
      if (result.kind === 'stale') return;
      if (result.kind === 'failed') {
        this.failFocus(expected, result.error);
        return;
      }
      const listPayload = { sessions: this.filterDeletedListItems(result.payload.sessions) };
      if (expected !== this.focusGeneration || startedRuntimeGeneration !== this.runtimeGeneration) return;
      desiredSessionId = this.newerSelection(selectionAtStart, resolvedDirectory) ?? desiredSessionId;
      let matchedSession = desiredSessionId
        ? listPayload.sessions.find((item) => item.session.id === desiredSessionId)
        : undefined;
      if (desiredSessionId && !matchedSession && !this.isDeleted(desiredSessionId)) {
        try {
          const detail = await piClient.getSession(desiredSessionId, { directory: resolvedDirectory, runtimeKey });
          if (expected !== this.focusGeneration || startedRuntimeGeneration !== this.runtimeGeneration) return;
          if (detail?.session?.id) {
            if (
              detail.session.directory
              && normalizePath(detail.session.directory) !== normalizePath(resolvedDirectory)
              && expected === this.focusGeneration
            ) {
              // Session lives in a different folder than the one we just
              // focused; recurse rather than corrupt the new folder's list.
              if (!this.newerSelection(selectionAtStart, resolvedDirectory)) {
                await this.focusProject(detail.session.directory, desiredSessionId);
                return;
              }
            } else {
              listPayload.sessions.unshift({ session: detail.session, updatedAt: detail.session.updatedAt });
              matchedSession = { session: detail.session, updatedAt: detail.session.updatedAt };
            }
          }
        } catch (lookupError) {
          if (expected !== this.focusGeneration || startedRuntimeGeneration !== this.runtimeGeneration) return;
          if (isInvalidSessionError(lookupError)) {
            // Authoritative missing session: commit normal deletion cleanup
            // and fall through to the next active session without retaining
            // the missing id. Other failures keep the requested id selected
            // so hydrate() can surface a per-session load error.
            this.commitDeletion(desiredSessionId, resolvedDirectory);
          }
          // Other failures keep the requested id selected; hydrate() records
          // a per-session load error so the chat can leave the logo instead
          // of spinning.
        }
      }
      if (expected !== this.focusGeneration || startedRuntimeGeneration !== this.runtimeGeneration) return;
      const latestSelection = this.newerSelection(selectionAtStart, resolvedDirectory);
      const desiredCanRemainSelected = desiredSessionId && !this.isDeleted(desiredSessionId);
      const nextSelectedSessionId = (latestSelection && !this.isDeleted(latestSelection) ? latestSelection : null)
        ?? matchedSession?.session.id
        ?? (desiredCanRemainSelected ? desiredSessionId : (
          listPayload.sessions.find((item) => !item.session.archived)?.session.id
          ?? null
        ));
      this.pendingPreferredSessionId = null;
      const listGates = this.createDirectoryListGates(result.payload);
      const nextCatalog = applyDirectoryListWithReconciliation(baseline, this.state.catalog, resolvedDirectory, listPayload.sessions, Date.now(), this.deletedSessionIds, listGates.options);
      const catalogChanged = nextCatalog !== this.state.catalog;
      this.state = {
        ...this.state,
        sessions: listPayload.sessions,
        selectedSessionId: nextSelectedSessionId,
        sessionsListStatus: 'ready',
        focusPending: !!nextSelectedSessionId && !this.hydratedSessionIds.has(nextSelectedSessionId),
        error: null,
        catalog: nextCatalog,
      };
      listGates.commit(listPayload.sessions);
      const listTopics: string[] = [TOPIC_CHROME];
      if (catalogChanged) listTopics.push(TOPIC_CATALOG);
      this.emit(listTopics);
      if (catalogChanged) this.raiseOrderingBaselinesForDirectory(resolvedDirectory);
      if (nextSelectedSessionId) this.touchLastAccess(nextSelectedSessionId);
      if (nextSelectedSessionId && !this.hydratedSessionIds.has(nextSelectedSessionId)) {
        await this.hydrate(nextSelectedSessionId, this.runtimeGeneration);
        if (expected === this.focusGeneration) {
          // The hydrate may have flipped focusPending back through
          // commitHydratedSession; reconcile against actual state.
          if (
            this.state.focusPending
            && this.state.selectedSessionId === nextSelectedSessionId
            && this.hydratedSessionIds.has(nextSelectedSessionId)
          ) {
            this.state = { ...this.state, focusPending: false };
            this.emitChrome();
          }
        }
      } else if (
        nextSelectedSessionId
        && this.hydratedSessionIds.has(nextSelectedSessionId)
        && this.state.focusPending
      ) {
        this.state = { ...this.state, focusPending: false };
        this.emitChrome();
      }
    } catch (error) {
      if (expected === this.focusGeneration && startedRuntimeGeneration === this.runtimeGeneration) {
        this.failFocus(expected, asError(error));
      }
    } finally {
      if (expected === this.focusGeneration && this.pendingFocus?.expected === expected) {
        this.pendingFocus = null;
      }
    }
  }

  /** False-empty guard: a list failure is recorded as `'failed'` rather
   *  than `sessions: []`, and the error stays attached to the focused
   *  slice only. The cluster `connection` is not flipped. */
  private failFocus(expected: number, error: PiRequestError) {
    if (expected !== this.focusGeneration) return;
    this.state = {
      ...this.state,
      sessions: [],
      sessionsListStatus: 'failed',
      focusPending: false,
      error,
    };
    this.emitChrome();
  }

  /** Classify which errors are transient enough to retry once before we
   *  commit a `failed` focus state. Server 5xx and explicit daemon
   *  unavailability qualify; a 4xx (except 408/429) or a malformed
   *  response should not be retried because it is not going to disappear
   *  on its own. */
  private shouldRetryFocusError(error: unknown): boolean {
    if (error instanceof PiRequestError) {
      if (error.code === 'DAEMON_UNAVAILABLE') return true;
      const status = (error as { status?: number }).status;
      if (typeof status === 'number' && status >= 500 && status < 600) return true;
      if (status === 408 || status === 429) return true;
      return false;
    }
    return true;
  }

  private async fetchFocusListWithRetry(
    resolvedDirectory: string,
    expected: number,
    startedRuntimeGeneration: number,
    runtimeKey: string,
  ): Promise<
    | { kind: 'stale' }
    | { kind: 'failed'; error: PiRequestError }
    | { kind: 'ok'; payload: { sessions: PiSessionListItem[]; streamEpoch?: string } }
  > {
    try {
      const result = await piClient.listSessions({ directory: resolvedDirectory, runtimeKey });
      if (expected !== this.focusGeneration || startedRuntimeGeneration !== this.runtimeGeneration) return { kind: 'stale' };
      // A stale-epoch list predates the daemon restart; retry once, then
      // surface a scoped failure rather than committing old membership.
      if (!this.isListResponseCurrent(result)) {
        throw new PiRequestError('DAEMON_REQUEST_FAILED', 'Session list predates the current stream epoch');
      }
      return { kind: 'ok', payload: result };
    } catch (error) {
      if (!this.shouldRetryFocusError(error)) {
        return { kind: 'failed', error: asError(error) };
      }
      await delayBeforeRetry();
      if (expected !== this.focusGeneration || startedRuntimeGeneration !== this.runtimeGeneration) return { kind: 'stale' };
      try {
        const result = await piClient.listSessions({ directory: resolvedDirectory, runtimeKey });
        if (expected !== this.focusGeneration || startedRuntimeGeneration !== this.runtimeGeneration) return { kind: 'stale' };
        if (!this.isListResponseCurrent(result)) {
          throw new PiRequestError('DAEMON_REQUEST_FAILED', 'Session list predates the current stream epoch');
        }
        return { kind: 'ok', payload: result };
      } catch (retryError) {
        return { kind: 'failed', error: asError(retryError) };
      }
    }
  }

  /** Start the first-attach transcript prefetch for a known preferred
   *  session id. The request runs while `selectProject` → health →
   *  `listSessions` resolve; later `open()` steps reuse the in-flight
   *  response instead of issuing a second `getSession`. A sidecar no-op
   *  catch keeps an unconsumed rejection from surfacing as an unhandled
   *  promise rejection; consumers still observe the original outcome. */
  private startTranscriptPrefetch(sessionId: PiSessionId, directory: string, runtimeKey: string, generation: number): void {
    if (!sessionId || this.isDeleted(sessionId)) return;
    const promise = piClient.getSession(sessionId, { directory, runtimeKey });
    void promise.catch(() => undefined);
    this.transcriptPrefetch = { sessionId, directory, runtimeKey, generation, promise };
  }
  private clearTranscriptPrefetch(): void {
    this.transcriptPrefetch = null;
  }
  /** Take the prefetch for single-use consumption. Returns the in-flight
   *  promise only when every recorded coordinate still matches; clears
   *  the field on every call so a second consumer always falls back to a
   *  fresh request. Rejection propagates to the taker, which handles it
   *  exactly as if its own request had failed there. */
  private takeTranscriptPrefetch(
    sessionId: PiSessionId,
    directory: string,
    runtimeKey: string,
    generation: number,
  ): Promise<Awaited<ReturnType<typeof piClient.getSession>>> | null {
    const current = this.transcriptPrefetch;
    this.transcriptPrefetch = null;
    if (!current) return null;
    if (current.generation !== generation) return null;
    if (current.sessionId !== sessionId) return null;
    if (current.directory !== directory || current.runtimeKey !== runtimeKey) return null;
    if (this.isDeleted(sessionId)) return null;
    return current.promise;
  }
  /** Await the prefetch for hydrate. A rejection or stale generation
   *  yields `undefined` so hydrate falls back to a fresh request exactly
   *  as it would had its own fetch failed. */
  private async consumeTranscriptPrefetch(
    sessionId: PiSessionId,
    directory: string,
    runtimeKey: string,
    generation: number,
  ): Promise<Awaited<ReturnType<typeof piClient.getSession>> | undefined> {
    const pending = this.takeTranscriptPrefetch(sessionId, directory, runtimeKey, generation);
    if (!pending) return undefined;
    try {
      const detail = await pending;
      if (generation !== this.runtimeGeneration) return undefined;
      return detail;
    } catch {
      return undefined;
    }
  }

  /** `preferredDetail` is the read that told the caller which folder the
   *  preferred session is in; it is used in place of the prefetch, and
   *  validated against the stream epoch like one. */
  async open(
    directory: string,
    preferredSessionId?: PiSessionId | null,
    preferredDetail?: Awaited<ReturnType<typeof piClient.getSession>>,
  ): Promise<void> {
    // First-attach / runtime-switch bootstrap path. If the cluster already
    // covers the connected runtime (stream up OR `connection: 'ready'`
    // between health probe and stream assignment), a directory change is a
    // focus change — see `start` and `focusProject`. `open` remains the
    // right entry for the very first project discovery (no probe, no
    // cluster) and for legacy callers that intentionally want a full
    // cluster rebuild.
    if (
      this.hasClusterAttached()
      && this.state.connection !== 'error'
      && this.state.connection !== 'unavailable'
    ) {
      if (normalizePath(directory) === normalizePath(this.state.directory)) {
        if (preferredSessionId && preferredSessionId !== this.state.selectedSessionId) {
          await this.select(preferredSessionId);
        }
        return;
      }
      await this.focusProject(directory, preferredSessionId ?? null);
      return;
    }
    if (directory === this.state.directory && this.state.connection === 'loading') {
      if (preferredSessionId && preferredSessionId !== this.state.selectedSessionId) {
        this.pendingPreferredSessionId = preferredSessionId;
        this.state = { ...this.state, selectedSessionId: preferredSessionId, error: null };
        this.emitChrome();
      }
      return;
    }
    if (directory === this.state.directory && this.state.connection === 'ready') {
      if (preferredSessionId && preferredSessionId !== this.state.selectedSessionId) await this.select(preferredSessionId);
      return;
    }
    this.providerRefreshRevisionByDirectory.clear();
    const expected = ++this.runtimeGeneration;
    this.focusGeneration = expected;
    this.pendingFocus = null;
    // A first attach with no explicit preference must not clear a selection
    // made before the provider mounted. A directory change cannot inherit it.
    const earlySelection = !preferredSessionId && this.userSelection
      && (!this.userSelection.directory || normalizePath(this.userSelection.directory) === normalizePath(directory))
      ? this.userSelection.id : null;
    this.pendingPreferredSessionId = preferredSessionId ?? earlySelection;
    const selectionAtStart = this.selectionRevision;
    this.hydratedSessionIds.clear();
    this.activityPhaseById.clear();
    this.pendingPromptById.clear();
    this.promptGenerationById.clear();
    this.acceptedPromptGenerationById.clear();
    this.lastAccessById.clear();
    this.lastAccessClock = 0;
    this.lastSelectedByDirectory.clear();
    this.directoryRefreshGenerationByDirectory.clear();
    // This is a same-runtime cluster rebuild, not a runtime switch. Keep
    // deletion tombstones so late reads from the displaced cluster cannot
    // resurrect sessions that were already authoritatively removed.
    this.evictionScheduled = false;
    this.restoringTranscriptById.clear();
    this.hydrateInflightById.clear();
    this.historyInflightById.clear();
    // A newer first attach supersedes any prefetch the previous
    // generation left unconsumed; the take-time generation check would
    // reject it, but drop it here so no stale entry lingers.
    this.clearTranscriptPrefetch();
    this.cadence.dispose();
    this.stream?.dispose(); this.stream = null;
    this.recordClusterConnectionChange('loading');
    this.state = {
      ...this.state,
      directory,
      selectedSessionId: this.pendingPreferredSessionId,
      connection: 'loading',
      hydratedSessionIds: new Set(),
      reducer: {
        bySession: new Map(this.state.reducer.bySession),
        lastSequence: new Map(this.state.reducer.lastSequence),
      },
    };
    // Same-runtime rebuild keeps resident rows while prompt tracking resets;
    // a carried-over pre-echo marker must not survive it.
    this.stripAwaitingPromptEchoMarkers();
    this.emitChrome();
    const runtimeKey = getRuntimeKey();
    const baseline = this.state.catalog;
    // The transcript fetch does not depend on project selection, health,
    // or the list when the preferred session id is already known: start
    // it now so it flies while the serial bootstrap below resolves. The
    // existence lookup and hydrate consume this same in-flight response.
    if (preferredDetail && preferredDetail.session.id === this.pendingPreferredSessionId) {
      this.transcriptPrefetch = {
        sessionId: preferredDetail.session.id,
        directory,
        runtimeKey,
        generation: expected,
        promise: Promise.resolve(preferredDetail),
      };
    } else if (this.pendingPreferredSessionId) {
      this.startTranscriptPrefetch(this.pendingPreferredSessionId, directory, runtimeKey, expected);
    }
    try {
      const selected = await piClient.selectProject(directory, { runtimeKey });
      if (expected !== this.runtimeGeneration) return;
      const scope: PiClientScope = { directory: selected.directory, runtimeKey };
      if (selected.directory !== directory) {
        this.state = { ...this.state, directory: selected.directory };
        this.emitChrome();
      }
      const health = await piClient.health(scope);
      if (expected !== this.runtimeGeneration) return;
      if (health.state !== 'ready') throw new PiRequestError(health.error?.code ?? 'DAEMON_UNAVAILABLE', health.error?.message);
      // First attach establishes the stream lifetime; without it cursors
      // cannot survive a daemon restart. A rebuild that lands on a restarted
      // daemon (for example after a reconnect failed while it was down) is a
      // verified epoch change: reset old-lifetime state and settle its
      // carried-over activity like the other verified paths.
      const healthEpoch = (health as { streamEpoch?: string }).streamEpoch;
      if (typeof healthEpoch === 'string' && healthEpoch.length > 0 && this.streamEpoch !== null && healthEpoch !== this.streamEpoch) {
        this.applyVerifiedEpochChange(healthEpoch);
        this.emit([TOPIC_CHROME, TOPIC_CATALOG]);
      } else {
        this.adoptStreamEpoch(healthEpoch);
      }
      const initialHealth: Extract<PiBootstrapHealth, { state: 'ready' }> = {
        state: 'ready',
        protocolVersion: health.protocolVersion,
        capabilities: [...health.capabilities],
        ...(typeof health.streamEpoch === 'string' ? { streamEpoch: health.streamEpoch } : {}),
      };
      const result = await piClient.listSessions(scope);
      if (expected !== this.runtimeGeneration) return;
      // A stale-epoch first-attach list predates the daemon restart.
      if (!this.isListResponseCurrent(result)) {
        throw new PiRequestError('DAEMON_REQUEST_FAILED', 'Session list predates the current stream epoch');
      }
      // Filter tombstones once, before matched-session lookup, so a deleted
      // session can neither be matched, selected, nor re-entered the catalog.
      const listedSessions = this.filterDeletedListItems(result.sessions);
      const desiredSessionId = this.newerSelection(selectionAtStart, selected.directory)
        ?? this.pendingPreferredSessionId ?? preferredSessionId;
      let matchedSession = desiredSessionId ? listedSessions.find((item) => item.session.id === desiredSessionId) : undefined;
      // A lookup detail for the finally selected id is forwarded to
      // hydrate as `initialDetail`, where bootstrap validates it exactly
      // like a fresh read — so lookup and hydrate share one request.
      let lookupDetail: Awaited<ReturnType<typeof piClient.getSession>> | null = null;
      if (desiredSessionId && !matchedSession && !this.isDeleted(desiredSessionId)) {
        try {
          const detail = await (this.takeTranscriptPrefetch(desiredSessionId, directory, runtimeKey, expected)
            ?? piClient.getSession(desiredSessionId, { directory, runtimeKey }));
          if (expected !== this.runtimeGeneration) return;
          if (detail?.session?.directory && detail.session.directory !== directory) {
            if (expected !== this.runtimeGeneration) return;
            if (!this.newerSelection(selectionAtStart, selected.directory)) {
              await this.open(detail.session.directory, desiredSessionId, detail);
              return;
            }
          } else if (detail?.session?.id) {
            listedSessions.unshift({ session: detail.session, updatedAt: detail.session.updatedAt });
            matchedSession = { session: detail.session, updatedAt: detail.session.updatedAt };
            lookupDetail = detail;
          }
        } catch (lookupError) {
          if (expected !== this.runtimeGeneration) return;
          if (isInvalidSessionError(lookupError)) {
            // Authoritative missing session on first attach: commit normal
            // deletion cleanup and fall through to the next active session
            // without retaining the missing id. Other failures keep the
            // requested id selected so hydrate() can surface its load error.
            this.commitDeletion(desiredSessionId, directory);
          }
          // Other failures keep the requested id selected; hydrate() records
          // a per-session load error so the chat can leave the logo instead
          // of spinning.
        }
      }
      const latestSelection = this.newerSelection(selectionAtStart, selected.directory);
      const desiredCanRemainSelected = desiredSessionId && !this.isDeleted(desiredSessionId);
      const selectedSessionId = (latestSelection && !this.isDeleted(latestSelection) ? latestSelection : null)
        ?? matchedSession?.session.id
        ?? (desiredCanRemainSelected ? desiredSessionId : (
          listedSessions.find((item) => !item.session.archived)?.session.id
          ?? null
        ));
      this.pendingPreferredSessionId = null;
      // First-attach: the cluster owns this runtime the moment its list
      // resolves. A folder click during list → hydrate → stream-attach
      // must focus, not dispose. `commitHydratedSession` keeps
      // `connection` untouched; we flip to `'ready'` here so the cluster
      // is considered attached before SSE is plugged.
      const listGates = this.createDirectoryListGates(result, { streamAttaching: true });
      const nextCatalog = applyDirectoryListWithReconciliation(baseline, this.state.catalog, selected.directory, listedSessions, Date.now(), this.deletedSessionIds, listGates.options);
      const catalogChanged = nextCatalog !== this.state.catalog;
      this.recordClusterConnectionChange('ready');
      this.state = {
        ...this.state,
        sessions: listedSessions,
        selectedSessionId,
        connection: 'ready',
        catalog: nextCatalog,
      };
      listGates.commit(listedSessions);
      const openTopics: string[] = [TOPIC_CHROME];
      if (catalogChanged) openTopics.push(TOPIC_CATALOG);
      this.emit(openTopics);
      if (catalogChanged) this.raiseOrderingBaselinesForDirectory(selected.directory);
      // The epoch is established; pull the global pending-input list once
      // for bootstrap. Non-blocking and never authoritative-empty.
      this.refreshPendingInputList();
      if (selectedSessionId) {
        // The prefetch (or the lookup detail above) already carries this
        // id's transcript when it won selection: reuse it instead of a
        // second request. A different winner means the prefetch belongs
        // to another id and must not survive. A rejected prefetch yields
        // `undefined` so hydrate fetches fresh, exactly as today.
        let initialDetail: Awaited<ReturnType<typeof piClient.getSession>> | undefined;
        if (selectedSessionId === desiredSessionId) {
          initialDetail = lookupDetail
            ?? await this.consumeTranscriptPrefetch(selectedSessionId, directory, runtimeKey, expected);
        } else {
          this.clearTranscriptPrefetch();
        }
        await this.hydrate(selectedSessionId, expected, undefined, {
          initialHealth,
          initialSessions: listedSessions,
          ...(initialDetail ? { initialDetail } : {}),
        });
      }
      if (expected === this.runtimeGeneration && this.state.connection === 'ready') this.recoveryRestarts = 0;
    } catch (error) { if (expected === this.runtimeGeneration) this.reportError(error); }
  }

  async select(sessionId: PiSessionId, targetDirectory?: string): Promise<void> {
    if (!sessionId) return;
    // A deleted session never takes the selection back. The deletion already
    // chose the next session; a surface still rendering the old id would
    // otherwise swap the two with the UI-store bridge on every commit (#305).
    if (this.deletedSessionIds.has(sessionId)) return;
    const sessionDir = targetDirectory
      ?? this.state.reducer.bySession.get(sessionId)?.directory
      ?? this.state.sessions.find((item) => item.session.id === sessionId)?.session.directory;
    this.userSelection = { id: sessionId, directory: sessionDir ?? this.state.directory, revision: ++this.selectionRevision };
    if (sessionDir && normalizePath(sessionDir) !== normalizePath(this.state.directory)) {
      // Cross-folder select: stay inside the live cluster. `open` is a no-op
      // (focus) when the stream is attached; `focusProject` only swaps the
      // pointer, never disposes the stream.
      if (this.stream !== null) {
        await this.focusProject(sessionDir, sessionId);
        return;
      }
      await this.open(sessionDir, sessionId);
      return;
    }
    if (this.state.connection === 'loading') {
      if (this.state.selectedSessionId === sessionId) {
        return;
      }
      this.pendingPreferredSessionId = sessionId;
      this.state = { ...this.state, selectedSessionId: sessionId, error: null };
      this.emitChrome();
      return;
    }
    if (!this.state.directory) {
      // No focused folder: ask which one the session is in. When that
      // fails, hydrate below reads it again and records the load error.
      const [generation, revision] = [this.runtimeGeneration, this.selectionRevision];
      const directory = await piClient.getSession(sessionId, { runtimeKey: getRuntimeKey() })
        .then((detail) => detail.session.directory, () => null);
      if (generation !== this.runtimeGeneration || revision !== this.selectionRevision || this.isDeleted(sessionId)) return;
      if (directory) {
        await this.focusProject(directory, sessionId);
        return;
      }
    }
    if (sessionId === this.state.selectedSessionId) {
      this.touchLastAccess(sessionId);
      const resident = this.state.reducer.bySession.get(sessionId);
      if (!this.hydratedSessionIds.has(sessionId) || !resident) {
        await this.hydrate(sessionId, this.runtimeGeneration);
      }
      this.scheduleIdleEviction();
      return;
    }
    // Remember the last selection per folder so `start({directory})`
    // (no session hint) can pre-seed the focus's preferred id.
    if (this.state.directory) {
      this.lastSelectedByDirectory.set(normalizePath(this.state.directory) ?? this.state.directory, sessionId);
    }
    this.cadence.flush();
    this.state = { ...this.state, selectedSessionId: sessionId, error: null, focusPending: false };
    this.emitChrome();
    this.touchLastAccess(sessionId);
    const resident = this.state.reducer.bySession.get(sessionId);
    // A transcript read from disk while its sandbox could not start is read
    // again on every visit: the sandbox may work by now.
    if (this.stream && this.hydratedSessionIds.has(sessionId) && resident && !resident.readOnly) {
      this.scheduleIdleEviction();
      return;
    }
    await this.hydrate(sessionId, this.runtimeGeneration, undefined, resident?.readOnly ? { force: true } : undefined);
  }

  /** Read a session's detail again, whatever is resident. Used for a
   *  transcript shown read-only because its sandbox could not start: the
   *  answer is live once the sandbox works, and read-only again (or a load
   *  error) while it does not. */
  async reloadSession(sessionId: PiSessionId): Promise<void> {
    if (!sessionId) return;
    await this.hydrate(sessionId, this.runtimeGeneration, undefined, { force: true });
  }

  /** Last selection the cluster recorded for this directory. Returns
   *  `null` for folders the user has not focused yet or after a runtime
   *  switch. Used by `PiSessionProvider` to seed the focus path with a
   *  preferred id so warm folder switches can skip the chat loader. */
  lastSelectedSessionForDirectory(directory: string | null): PiSessionId | null {
    if (!directory) return null;
    return this.lastSelectedByDirectory.get(normalizePath(directory) ?? directory) ?? null;
  }

  /** Hydrate a resident session without changing `selectedSessionId` or
   *  the directory focus pointer. Used by chat surfaces that need a
   *  transcript for a session the user is not actively looking at
   *  (background child sessions inside a tool call). The call is a
   *  no-op when the session is already hydrated. */
  async ensureHydrated(sessionId: string): Promise<void> {
    if (!sessionId) return;
    const resident = this.state.reducer.bySession.get(sessionId);
    if (this.hydratedSessionIds.has(sessionId) && resident) {
      this.touchLastAccess(sessionId);
      return;
    }
    await this.hydrate(sessionId, this.runtimeGeneration);
  }

  async create(title?: string, options?: {
    directory?: string;
    model?: { providerId: string; modelId: string };
    thinking?: PiThinkingLevel;
    select?: boolean;
    /** The draft session to adopt (see `PiSessionCreateInput.draftSessionId`). */
    draftSessionId?: string;
  }): Promise<string> {
    const directory = options?.directory || this.directory(); const expected = this.runtimeGeneration;
    let model = options?.model;
    let thinking = options?.thinking;
    if (!model || (!thinking && !useConfigStore.getState().isInitialized)) {
      // Callers outside the initialized composer still need an authoritative
      // settings read. A failure must abort creation rather than silently use
      // an unknown default selection.
      const settings = await piClient.getSettings({ directory, runtimeKey: getRuntimeKey() });
      model ??= settings.pichamber.defaultModel;
      thinking = resolveCreateThinking({
        thinking,
        model,
        defaultThinkingByModel: settings.pichamber.defaultThinkingByModel,
        defaultThinking: settings.pichamber.defaultThinking,
      });
    } else if (!thinking) {
      // The composer can only supply a model after config initialization. Reuse
      // that authoritative settings snapshot instead of serializing another
      // settings request ahead of session creation.
      const config = useConfigStore.getState();
      thinking = resolveCreateThinking({
        model,
        defaultThinkingByModel: config.settingsDefaultThinkingByModel,
        defaultThinking: config.settingsDefaultThinking,
      });
    }
    const detail = await piClient.createSession({
      cwd: directory,
      ...(title ? { title } : {}),
      ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}),
      ...(options?.draftSessionId ? { draftSessionId: options.draftSessionId } : {}),
    }, { directory, runtimeKey: getRuntimeKey() });
    if (expected !== this.runtimeGeneration) return detail.session.id;
    this.state = {
      ...this.state,
      sessions: [{ session: detail.session, updatedAt: detail.session.updatedAt }, ...this.state.sessions],
      selectedSessionId: options?.select === false ? this.state.selectedSessionId : detail.session.id,
    };
    // Seed the catalog with the freshly created row before hydration so
    // sidebar / header surfaces see the new session without waiting for
    // the SSE echo. `upsertRecord` is a no-op when the row already exists
    // (e.g. a parallel event arrived first).
    const nextCatalog = upsertRecord(this.state.catalog, this.recordFromPiSession(detail.session));
    const catalogChanged = nextCatalog !== this.state.catalog;
    this.state = { ...this.state, catalog: nextCatalog };
    const createTopics: string[] = [TOPIC_CHROME];
    if (catalogChanged) createTopics.push(TOPIC_CATALOG);
    this.emit(createTopics);
    await this.hydrate(detail.session.id, expected, detail);
    return detail.session.id;
  }

  async rename(sessionId: string, title: string) {
    const expected = this.runtimeGeneration;
    const runtimeKey = getRuntimeKey();
    await piClient.renameSession({ sessionId, title }, this.scope());
    // A runtime switch while the RPC was in flight must not mutate the new
    // runtime's catalog with the old runtime's confirmation.
    if (expected !== this.runtimeGeneration || runtimeKey !== getRuntimeKey()) return;
    const now = Date.now();
    const nextCatalog = applyTitleChange(this.state.catalog, sessionId, title, now);
    const catalogChanged = nextCatalog !== this.state.catalog;
    this.state = {
      ...this.state,
      sessions: this.state.sessions.map((item) => item.session.id === sessionId ? { ...item, session: { ...item.session, title } } : item),
      catalog: nextCatalog,
    };
    const topics: string[] = [TOPIC_CHROME];
    if (catalogChanged) topics.push(TOPIC_CATALOG);
    this.emit(topics);
  }
  private resolveSessionDirectory(sessionId: string, explicitDirectory?: string): string | undefined {
    return explicitDirectory
      ?? this.state.catalog.byId.get(sessionId)?.directory
      ?? this.state.sessions.find((item) => item.session.id === sessionId)?.session.directory;
  }
  /**
   * Archive and unarchive are optimistic: the row changes before the server
   * answers, so it leaves (or rejoins) the sidebar at once. A failed write
   * puts the previous value back, unless a newer archive change for the same
   * session replaced it, and rethrows for the caller to report.
   */
  async archive(sessionId: string, archived: boolean, directory?: string) {
    const expected = this.runtimeGeneration;
    const runtimeKey = getRuntimeKey();
    const sessionDir = this.resolveSessionDirectory(sessionId, directory);
    const row = this.state.catalog.byId.get(sessionId);
    const previousArchived = row?.archived
      ?? this.state.sessions.find((item) => item.session.id === sessionId)?.session.archived;
    const previousArchivedAt = row?.archivedAt;
    const revision = ++this.archiveRevision;
    this.archiveRevisionById.set(sessionId, revision);
    // Archive state is not activity: only the flag and its time change, never
    // the row's last-prompt `updatedAt`.
    this.commitArchiveFlag(sessionId, archived, archived ? Date.now() : undefined);
    try {
      await piClient.archiveSession({ sessionId, archived }, this.scope(sessionDir));
    } catch (error) {
      const current = expected === this.runtimeGeneration
        && runtimeKey === getRuntimeKey()
        && this.archiveRevisionById.get(sessionId) === revision;
      if (current && typeof previousArchived === 'boolean') {
        this.commitArchiveFlag(sessionId, previousArchived, previousArchivedAt);
      }
      throw error;
    } finally {
      if (this.archiveRevisionById.get(sessionId) === revision) this.archiveRevisionById.delete(sessionId);
    }
  }
  private commitArchiveFlag(sessionId: string, archived: boolean, archivedAt?: number) {
    const nextCatalog = applyArchiveChange(this.state.catalog, sessionId, archived, archivedAt);
    const catalogChanged = nextCatalog !== this.state.catalog;
    this.state = {
      ...this.state,
      sessions: this.state.sessions.map((item) => item.session.id === sessionId ? { ...item, session: { ...item.session, archived } } : item),
      catalog: nextCatalog,
    };
    const topics: string[] = [TOPIC_CHROME];
    if (catalogChanged) topics.push(TOPIC_CATALOG);
    this.emit(topics);
  }
  /**
   * Clear the archived mark for a send this client is making (the server
   * clears it when it accepts the send). Returns the finish callback for the
   * send's outcome: a definite rejection puts the mark back; an unconfirmed
   * outcome re-lists the folder so the server's state decides.
   */
  private unarchiveForSend(sessionId: PiSessionId): (error?: unknown) => void {
    const existing = this.state.catalog.byId.get(sessionId);
    if (!existing?.archived) return () => undefined;
    const token = ++this.sendUnarchiveCounter;
    this.sendUnarchiveTokenById.set(sessionId, token);
    this.commitArchiveFlag(sessionId, false);
    const expected = this.runtimeGeneration;
    const directory = existing.directory;
    const archivedAt = existing.archivedAt;
    return (error) => {
      if (expected !== this.runtimeGeneration || this.sendUnarchiveTokenById.get(sessionId) !== token) return;
      this.sendUnarchiveTokenById.delete(sessionId);
      if (error === undefined) return;
      if (isDefiniteRequestRejection(error)) {
        if (this.state.catalog.byId.get(sessionId)?.archived === false) this.commitArchiveFlag(sessionId, true, archivedAt);
        return;
      }
      if (directory) void this.refreshDirectoryCatalog(directory);
    };
  }
  private scheduleRemoteSendRefresh(directory: string) {
    if (!directory || this.remoteSendRefreshTimers.has(directory)) return;
    const expected = this.runtimeGeneration;
    const timer = setTimeout(() => {
      this.remoteSendRefreshTimers.delete(directory);
      if (expected !== this.runtimeGeneration) return;
      void this.refreshDirectoryCatalog(directory);
    }, this.remoteSendRefreshDelayMs);
    this.remoteSendRefreshTimers.set(directory, timer);
  }
  async remove(sessionId: string, directory?: string) {
    const expected = this.runtimeGeneration;
    const runtimeKey = getRuntimeKey();
    const sessionDir = this.resolveSessionDirectory(sessionId, directory);
    // `deleteSession` treats 404 as success, so an already-deleted session still commits locally.
    await piClient.deleteSession({ sessionId, ignoreMissing: true }, sessionDir ? this.scope(sessionDir) : this.scope());
    if (expected !== this.runtimeGeneration || runtimeKey !== getRuntimeKey()) return;
    const selectedBefore = this.state.selectedSessionId;
    this.commitDeletion(sessionId, sessionDir);
    const selectedAfter = this.state.selectedSessionId;
    if (selectedAfter && selectedAfter !== selectedBefore) await this.hydrate(selectedAfter, expected);
  }
  async fork(sessionId: string, messageId?: string) {
    // Capture original title before fork so we can label the new branch.
    const originalTitle =
      this.state.sessions.find((item) => item.session.id === sessionId)?.session.title ??
      this.state.catalog.byId.get(sessionId)?.title ??
      '';
    const expected = this.runtimeGeneration;
    const runtimeKey = getRuntimeKey();
    const detail = await piClient.forkSession({ sessionId, ...(messageId ? { messageId } : {}) }, this.scope());
    if (expected !== this.runtimeGeneration || runtimeKey !== getRuntimeKey()) return;
    this.upsertAndHydrate(detail);
    // Make the fork obvious in the sidebar / header. Keep the original title
    // and append " (Fork)" once — don't double-append on repeated forks.
    const newTitleRaw = detail.session.title?.trim() || originalTitle.trim() || 'Untitled';
    if (!newTitleRaw.includes('(Fork)')) {
      const forkTitle = `${newTitleRaw} (Fork)`;
      // Fire-and-forget rename; the detail is already shown optimistically.
      void this.rename(detail.session.id, forkTitle).catch(() => {});
    }
  }
  async clone(sessionId: string) {
    const expected = this.runtimeGeneration;
    const runtimeKey = getRuntimeKey();
    const detail = await piClient.cloneSession({ sessionId }, this.scope());
    if (expected !== this.runtimeGeneration || runtimeKey !== getRuntimeKey()) return;
    this.upsertAndHydrate(detail);
  }
  async navigate(sessionId: string, messageId: string) {
    // Capture the pre-navigation active branch for the dock. Use the
    // reducer's current messages so we preserve ordering without
    // comparing entry IDs (which are random hex). Fetch failure must
    // not synthesize an empty abandoned branch.
    const previous = this.state.reducer.bySession.get(sessionId);
    const previousMessages = previous ? [...previous.messages.values()] : [];
    const previousPreviewById = new Map<string, string>();
    for (const msg of previousMessages) {
      const text = typeof (msg as { text?: string }).text === 'string' ? (msg as { text?: string }).text!.trim() : '';
      if (text) previousPreviewById.set(msg.id, text);
    }
    const expected = this.runtimeGeneration;
    // Bump per-session navigation generation so a stale hydrate that
    // started before this navigate cannot restore the old tail afterwards.
    const navGen = (this.navigationGenerationById.get(sessionId) ?? 0) + 1;
    this.navigationGenerationById.set(sessionId, navGen);
    this.navigationCounter = Math.max(this.navigationCounter, navGen);
    // Invalidate any in-flight hydrate for this session — its fetched
    // transcript is now stale (it was the pre-revert branch).
    this.hydrateInflightById.delete(sessionId);
    this.historyInflightById.delete(sessionId);
    try {
      const detail = await piClient.navigateSession(sessionId, messageId, this.scope());
      // If another navigate raced and bumped the generation, or the
      // runtime switched, this result is stale — discard it.
      if ((this.navigationGenerationById.get(sessionId) ?? 0) !== navGen) return detail;
      if (expected !== this.runtimeGeneration) return detail;
      // A detail generated by a previous daemon process predates the
      // current stream epoch; its sequence space is incompatible.
      if (!this.isResponseEpochCurrent(detail)) return detail;
      // Authoritative truncated commit — do not merge the old tail back in.
      const hydrated = this.sessionFromDetail(detail);
      this.commitNavigationSession(hydrated, detailPendingInputOf(detail), detail.session);
      const navigation = (detail as unknown as { navigation?: { targetEntryId: string; previousLeafId: string | null; newLeafId: string | null; editorText?: string } }).navigation;
      if (navigation && typeof navigation.targetEntryId === 'string' && detail.hasMoreBefore !== true) {
        const newIds = new Set(detail.messages.map((entry) => entry.message.id));
        const currentAbandoned = previousMessages
          .filter((msg) => !newIds.has(msg.id))
          .map((msg) => {
            const preview = (previousPreviewById.get(msg.id) ?? '').replace(/\s+/g, ' ').slice(0, 120) || '[No text]';
            const role = (msg as { role?: string }).role === 'assistant' ? 'assistant' as const : 'user' as const;
            return { id: msg.id, role, preview };
          });
        // Accumulate with any previously abandoned tail so the dock shows the
        // full discarded branch after successive reverts (e.g. revert to 6 then
        // to 3 should show 3..10, not just 3..5). Order is preserved.
        const oldNav = getRevertNavigation(sessionId);
        const seen = new Set(currentAbandoned.map((entry) => entry.id));
        const combined = [...currentAbandoned];
        for (const entry of oldNav?.abandoned ?? []) {
          if (!newIds.has(entry.id) && !seen.has(entry.id)) {
            combined.push(entry);
            seen.add(entry.id);
          }
        }
        if (combined.length === 0) {
          clearRevertNavigation(sessionId);
        } else {
          setRevertNavigation(
            sessionId,
            oldNav ? { ...navigation, previousLeafId: oldNav.previousLeafId } : navigation,
            combined,
          );
        }
      }
      return detail;
    } catch (error) {
      // On failure, roll back the generation bump so a later hydrate
      // is not incorrectly considered stale. Preserve existing state.
      const current = this.navigationGenerationById.get(sessionId);
      if (current === navGen) {
        if (navGen <= 1) this.navigationGenerationById.delete(sessionId);
        else this.navigationGenerationById.set(sessionId, navGen - 1);
      }
      throw error;
    }
  }
  async prompt(
    sessionId: string,
    text: string,
    delivery: 'prompt' | 'steer' | 'followUp',
    attachments?: Array<{ id: string }>,
    options?: { knownEmptyTranscript?: boolean; operationId?: string; streamEpoch?: string; directory?: string; runtimeKey?: string },
  ) {
    const expected = this.runtimeGeneration;
    const runtimeKey = options?.runtimeKey ?? getRuntimeKey();
    const scope = {
      directory: this.resolveSessionDirectory(sessionId, options?.directory),
      runtimeKey,
      ...(options?.streamEpoch ? { streamEpoch: options.streamEpoch } : {}),
    };
    if (runtimeKey !== getRuntimeKey()) throw new Error('Runtime changed before sending message.');
    let existing = this.state.reducer.bySession.get(sessionId);
    const hasAuthoritativeCreatedEmptyTranscript =
      options?.knownEmptyTranscript === true
      && this.hydratedSessionIds.has(sessionId)
      && existing !== undefined
      && existing.messages.size === 0;
    // Existing sessions with a missing or blank resident row must restore the
    // append-only log before going busy. A just-created session is the narrow
    // exception: its creation detail authoritatively established an empty log.
    // A read-only transcript (its sandbox could not start) is read again
    // first: when the sandbox works now, the answer binds the session to its
    // daemon, so the send carries that daemon's epoch.
    if (existing?.readOnly) {
      await this.hydrate(sessionId, expected, undefined, { force: true });
      if (expected !== this.runtimeGeneration || runtimeKey !== getRuntimeKey()) {
        throw new Error('Runtime changed before sending message.');
      }
      existing = this.state.reducer.bySession.get(sessionId);
    }
    if ((!existing || existing.messages.size === 0) && !hasAuthoritativeCreatedEmptyTranscript) {
      await this.hydrate(sessionId, expected);
      if (expected !== this.runtimeGeneration || runtimeKey !== getRuntimeKey()) {
        throw new Error('Runtime changed before sending message.');
      }
      existing = this.state.reducer.bySession.get(sessionId);
    }
    // LAN HTTP contexts expose getRandomValues but not randomUUID. Prepare
    // the ID before publishing busy state so random-source failures cannot
    // strand a prompt that was never sent. Keep the existing UUID v4 format.
    const operationId = options?.operationId ?? createBrowserUuid();
    const input = {
      sessionId,
      text,
      operationId,
      messageId: `msg_${operationId}`,
      // custom() surfaces this input opens are drawn at this tab's size.
      clientId: getTabClientId(),
      ...(attachments?.length ? { attachments } : {}),
    };
    const nextSession: PiReducerSessionState = existing
      ? { ...existing, lifecycle: 'busy' }
      : {
          sessionId,
          directory: this.state.directory
            ?? this.state.sessions.find((item) => item.session.id === sessionId)?.session.directory
            ?? '',
          lastSequence: this.state.reducer.lastSequence.get(sessionId) ?? -1,
          lifecycle: 'busy',
          messages: new Map(),
          partOrder: new Map(),
          parts: createReducerPartMap(),
          toolsByCallId: new Map(),
          streamingMessages: new Set(),
          queue: { steering: 0, followUp: 0 },
          extensionStatuses: new Map(),
          extensionControls: new Map(),
          extensionPanels: new Map(),
          extensionWidgets: new Map(),
          extensionDialogs: [],
          extensionNotices: [],
          extensionErrors: [],
        };
    // A plain prompt's user message only enters the transcript via server
    // echo, so the busy state below belongs to an unborn turn until then.
    // Steer and follow-up extend the live turn: explicitly clear any stale
    // marker so they keep today's behavior.
    if (delivery === 'prompt') {
      let baselineUserMessageId: string | null = null;
      if (existing) {
        for (const message of existing.messages.values()) {
          if (message.role === 'user') baselineUserMessageId = message.id;
        }
      }
      nextSession.awaitingPromptEcho = { baselineUserMessageId };
    } else {
      nextSession.awaitingPromptEcho = undefined;
    }
    const nextBySession = new Map(this.state.reducer.bySession);
    nextBySession.set(sessionId, nextSession);
    this.state = { ...this.state, reducer: { ...this.state.reducer, bySession: nextBySession } };
    const generation = (this.promptGenerationById.get(sessionId) ?? 0) + 1;
    this.promptGenerationById.set(sessionId, generation);
    this.pendingPromptById.add(sessionId);
    this.promoteSession(sessionId, 'active', { reorder: true });
    this.touchSessionList(sessionId);
    const promptedAt = Date.now();
    const nextCatalog = touchRecordUpdatedAt(
      applyLifecycleChange(this.state.catalog, sessionId, 'busy'),
      sessionId,
      promptedAt,
      {
        directory: nextSession.directory || this.state.directory || '',
        lifecycle: 'busy',
      },
    );
    const catalogChanged = nextCatalog !== this.state.catalog;
    this.state = { ...this.state, catalog: nextCatalog };
    const promptTopics: string[] = [`session:${sessionId}`, TOPIC_CHROME];
    if (catalogChanged) promptTopics.push(TOPIC_CATALOG);
    this.emit(promptTopics);
    const finishUnarchive = this.unarchiveForSend(sessionId);
    try {
      let result;
      if (delivery === 'steer') result = await piClient.sendSteer(input, scope);
      else if (delivery === 'followUp') result = await piClient.sendFollowUp(input, scope);
      else result = await piClient.sendPrompt(input, scope);
      if (this.promptGenerationById.get(sessionId) === generation) {
        this.acceptedPromptGenerationById.set(sessionId, generation);
      }
      // Sending on the new branch commits it — stale revert/redo becomes
      // invalid. The old branch remains discoverable via GET /tree.
      clearRevertNavigation(sessionId);
      if (delivery === 'prompt' && text.trimStart().startsWith('/')) {
        // Native extension commands can finish without an assistant turn. The
        // lifecycle/model events normally settle the optimistic row, but a
        // command sent while the event stream is attaching can fall entirely
        // inside that gap. Reconcile only while this prompt is still pending;
        // ordinary slash prompts leave pending state as soon as their agent
        // turn starts and therefore pay no snapshot request.
        void this.reconcileAcceptedSlashPrompt(sessionId, generation, expected);
      }
      finishUnarchive();
      return result;
    } catch (error) {
      finishUnarchive(error);
      recordMobileDiagnosticError('prompt-send', error);
      if (expected !== this.runtimeGeneration || runtimeKey !== getRuntimeKey()) throw error;
      if (isSessionInUseError(error) && !isSessionSwitchingError(error)) {
        // Another PiChamber instance owns this session. Record the chrome
        // signal so the composer locks for this session until a later
        // successful hydrate clears it; the transcript itself is preserved.
        // A session only finishing its turn before it changes daemons is
        // not locked: the same send works once it has moved.
        this.failSessionLoad(sessionId, error);
      }
      if (this.promptGenerationById.get(sessionId) === generation) {
        this.pendingPromptById.delete(sessionId);
        const current = this.state.reducer.bySession.get(sessionId);
        if (current?.lifecycle === 'busy' && current.streamingMessages.size === 0) {
          const reverted = new Map(this.state.reducer.bySession);
          // The send failed, so no user echo will arrive: the pre-echo
          // window is abandoned with the prompt.
          reverted.set(sessionId, { ...current, lifecycle: 'error', awaitingPromptEcho: undefined });
          this.state = { ...this.state, reducer: { ...this.state.reducer, bySession: reverted } };
          this.promoteSession(sessionId, 'settled');
          // The reducer record changed (lifecycle: error); chrome also
          // flips via the next selector read. Catalog is unchanged.
          this.emit([`session:${sessionId}`, TOPIC_CHROME]);
        }
      }
      throw error;
    }
  }
  private async reconcilePendingPromptSnapshot(
    sessionId: PiSessionId,
    generation: number,
    expectedRuntimeGeneration: number,
  ): Promise<boolean> {
    const resident = this.state.reducer.bySession.get(sessionId);
    // The session's own folder (a background session may not be in the
    // focused folder); with no folder known there is nothing to ask.
    const directory = resident?.directory
      || this.resolveSessionDirectory(sessionId)
      || this.state.directory;
    if (!directory) return false;
    try {
      const asked = this.ownershipClock;
      const detail = await piClient.getSession(sessionId, {
        directory,
        runtimeKey: getRuntimeKey(),
      });
      if (
        expectedRuntimeGeneration !== this.runtimeGeneration
        || this.promptGenerationById.get(sessionId) !== generation
        || detail.session.id !== sessionId
      ) {
        return false;
      }
      // A daemon restart verified while the read was in flight makes it a
      // retired lifetime's state: never settle or commit it.
      if (!this.isResponseEpochCurrent(detail, asked)) return false;
      const currentSequence = this.state.reducer.lastSequence.get(sessionId)
        ?? this.state.reducer.bySession.get(sessionId)?.lastSequence
        ?? -1;
      if (currentSequence > detail.lastSequence) return false;
      if (
        (detail.lifecycle === 'busy' || detail.lifecycle === 'retry')
        && typeof detail.runStartedAt === 'number'
      ) {
        adoptServerRunTiming(detail.session.id, detail.runStartedAt, detail.serverNow);
      }
      const settled = detail.lifecycle !== 'busy'
        && detail.lifecycle !== 'retry'
        && detail.isStreaming !== true;
      if (settled) {
        this.pendingPromptById.delete(sessionId);
        const current = this.state.reducer.bySession.get(sessionId);
        if (current?.lifecycle === 'busy' || current?.lifecycle === 'retry') {
          const bySession = new Map(this.state.reducer.bySession);
          // Settled with no live events: the prompt is abandoned, and with
          // it the pre-echo window.
          bySession.set(sessionId, { ...current, lifecycle: 'idle', awaitingPromptEcho: undefined });
          this.state = {
            ...this.state,
            reducer: { ...this.state.reducer, bySession },
          };
        }
      }
      this.commitSessionDetail(detail);
      return settled;
    } catch {
      // The event stream remains primary. A failed fallback must preserve
      // the optimistic/live state rather than turning failure into idle.
      return false;
    }
  }

  /** An accepted send whose lifecycle events were missed would stay pending
   *  (busy) forever. An idle listing triggers one authoritative detail read,
   *  taken after acceptance, which settles it or keeps it. A listing that
   *  arrives during that read (for example from a restarted daemon whose
   *  lifetime retires the running read) is coalesced into one more read. */
  private reconcileAcceptedPromptFromList(sessionId: PiSessionId): void {
    const generation = this.promptGenerationById.get(sessionId);
    if (generation === undefined) return;
    if (this.acceptedPromptReconcileInFlight.has(sessionId)) {
      this.acceptedPromptReconcileInFlight.set(sessionId, true);
      return;
    }
    this.acceptedPromptReconcileInFlight.set(sessionId, false);
    void this.reconcilePendingPromptSnapshot(sessionId, generation, this.runtimeGeneration)
      .catch(() => false)
      .finally(() => {
        const again = this.acceptedPromptReconcileInFlight.get(sessionId) === true;
        this.acceptedPromptReconcileInFlight.delete(sessionId);
        const current = this.promptGenerationById.get(sessionId);
        if (
          again
          && this.pendingPromptById.has(sessionId)
          && current !== undefined
          && this.acceptedPromptGenerationById.get(sessionId) === current
        ) {
          this.reconcileAcceptedPromptFromList(sessionId);
        }
      });
  }

  private async reconcileAcceptedSlashPrompt(
    sessionId: PiSessionId,
    generation: number,
    expectedRuntimeGeneration: number,
  ): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 750));
    if (
      expectedRuntimeGeneration !== this.runtimeGeneration
      || this.promptGenerationById.get(sessionId) !== generation
      || !this.pendingPromptById.has(sessionId)
    ) {
      return;
    }

    if (!(await this.reconcilePendingPromptSnapshot(sessionId, generation, expectedRuntimeGeneration))) return;
    // A non-streaming extension can continue mutating model/thinking/UI state
    // briefly after it first appears idle. Take one bounded final snapshot so
    // a client that missed the whole event burst still converges.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    if (
      expectedRuntimeGeneration !== this.runtimeGeneration
      || this.promptGenerationById.get(sessionId) !== generation
    ) {
      return;
    }
    await this.reconcilePendingPromptSnapshot(sessionId, generation, expectedRuntimeGeneration);
  }

  abort = (sessionId: string) => piClient.abortSession({ sessionId }, this.scope());
  compact = (sessionId: string, customInstructions?: string) => piClient.compactSession({
    sessionId,
    ...(customInstructions ? { customInstructions } : {}),
  }, this.scope());
  runBash = async (sessionId: string, command: string, options?: { excludeFromContext?: boolean }) => {
    const scope = this.scope();
    const finishUnarchive = this.unarchiveForSend(sessionId);
    try {
      const result = await piClient.runBash({
        sessionId,
        command,
        ...(options?.excludeFromContext ? { excludeFromContext: true } : {}),
        // custom() surfaces this command opens are drawn at this tab's size.
        clientId: getTabClientId(),
      }, scope);
      finishUnarchive();
      return result;
    } catch (error) {
      finishUnarchive(error);
      throw error;
    }
  };
  abortBash = (sessionId: string) => piClient.abortBash({ sessionId }, this.scope());
  setModel = (sessionId: string, providerId: string, modelId: string) => piClient.setSessionModel({ sessionId, model: { providerId, modelId } }, this.scope());
  setThinking = (sessionId: string, thinking: PiThinkingLevel) => piClient.setSessionThinking({ sessionId, thinking }, this.scope());
  tree = (sessionId: string) => piClient.getSessionTree(sessionId, this.scope());
  providers = () => piClient.listProviders({ runtimeKey: getRuntimeKey() });
  upload = (input: { filename: string; mime: string; base64: string }) => piClient.createAttachment(input, this.scope());
  uploadFile = (file: Blob, input: { filename: string; mime: string; signal?: AbortSignal }) => piClient.uploadAttachment(file, input, this.scope());
  deleteUpload = (id: string) => piClient.deleteAttachment(id, this.scope());
  selected(): PiProjectedSession | null { const id = this.state.selectedSessionId; const session = id ? this.state.reducer.bySession.get(id) : undefined; return session ? projectSession(session) : null; }

  /** Consume live editor operations once so remount/revisit cannot replay them. */
  consumeExtensionEditor(sessionId: PiSessionId, sequence: number): void {
    const current = this.state.reducer.bySession.get(sessionId);
    if (!current) return;
    const existingOps = current.extensionEditorOps ?? (current.extensionEditor ? [current.extensionEditor] : []);
    const remainingOps = existingOps.filter((op) => op.sequence > sequence);
    const nextOp = remainingOps.length > 0 ? remainingOps[remainingOps.length - 1] : undefined;
    if (current.extensionEditor === undefined && current.extensionEditorOps === undefined && remainingOps.length === 0) return;
    const bySession = new Map(this.state.reducer.bySession);
    bySession.set(sessionId, {
      ...current,
      extensionEditorOps: remainingOps.length > 0 ? remainingOps : undefined,
      extensionEditor: nextOp,
    });
    this.state = { ...this.state, reducer: { ...this.state.reducer, bySession } };
    this.emit([`session:${sessionId}`]);
  }

  /** Remove an answered extension dialog from the pending queue (no-op if absent). */
  dismissExtensionDialog(sessionId: PiSessionId, requestId: string): void {
    const nextReducer = dismissExtensionDialog(this.state.reducer, sessionId, requestId);
    if (nextReducer === this.state.reducer) return;
    this.state = { ...this.state, reducer: nextReducer };
    this.emit([`session:${sessionId}`, TOPIC_DIALOGS]);
  }

  /** Drop a custom() surface the server reports as no longer open (no-op if absent). */
  dropExtensionSurface(sessionId: PiSessionId, surfaceId: string): void {
    const nextReducer = dropExtensionSurface(this.state.reducer, sessionId, surfaceId);
    if (nextReducer === this.state.reducer) return;
    this.state = { ...this.state, reducer: nextReducer };
    this.emit([`session:${sessionId}`]);
  }

  private sessionFromDetail(detail: Awaited<ReturnType<typeof piClient.getSession>>) {
    return hydrateSessionFromDetail(detail).session;
  }

  async loadOlderMessages(sessionId: PiSessionId): Promise<boolean> {
    const inFlight = this.historyInflightById.get(sessionId);
    if (inFlight) return inFlight;
    const resident = this.state.reducer.bySession.get(sessionId);
    if (!resident?.hasMoreBefore || !resident.beforeCursor) return false;
    // A committed deletion is authoritative; never start (or continue) a
    // history page for a tombstoned session.
    if (this.isDeleted(sessionId)) return false;
    const expectedRuntime = this.runtimeGeneration;
    const expectedNavigation = this.navigationGenerationById.get(sessionId) ?? 0;
    const expectedCursor = resident.beforeCursor;
    const runtimeKey = getRuntimeKey();
    const task = piClient.getSessionMessages(sessionId, { before: expectedCursor }, {
      directory: resident.directory,
      runtimeKey,
    }).then((detail) => {
      if (expectedRuntime !== this.runtimeGeneration || runtimeKey !== getRuntimeKey()) return false;
      if ((this.navigationGenerationById.get(sessionId) ?? 0) !== expectedNavigation) return false;
      const current = this.state.reducer.bySession.get(sessionId);
      if (!current || current.beforeCursor !== expectedCursor || detail.session.id !== sessionId) return false;
      // A deletion committed while the page request was in flight wins over
      // the response; merging here would resurrect the transcript row.
      if (this.isDeleted(sessionId)) return false;
      // A page generated by a previous daemon process predates the current
      // stream epoch; its sequence space and cursor are incompatible.
      if (!this.isResponseEpochCurrent(detail)) return false;
      const page = hydrateSessionFromDetail(detail).session;
      const messages = new Map(page.messages);
      for (const [id, message] of current.messages) messages.set(id, message);
      const partOrder = new Map(page.partOrder);
      for (const [id, order] of current.partOrder) partOrder.set(id, order);
      const parts = createReducerPartMap(page.parts);
      for (const [id, part] of current.parts) parts.set(id, part);
      const toolsByCallId = new Map(page.toolsByCallId);
      for (const [callId, messageId] of current.toolsByCallId) toolsByCallId.set(callId, messageId);
      const merged: PiReducerSessionState = {
        ...current,
        messages,
        partOrder,
        parts,
        toolsByCallId,
        hasMoreBefore: page.hasMoreBefore === true,
        beforeCursor: page.beforeCursor,
        // Historical pages do not claim coverage of intervening live events.
        lastSequence: current.lastSequence,
      };
      const reducer = {
        bySession: new Map(this.state.reducer.bySession),
        lastSequence: new Map(this.state.reducer.lastSequence),
      };
      // The cursor stays: the row's own sequence can trail it (open
      // requests advance only the cursor), and moving it back would let a
      // replayed event apply twice.
      reducer.bySession.set(sessionId, merged);
      this.state = { ...this.state, reducer };
      this.touchLastAccess(sessionId);
      this.emit([`session:${sessionId}`]);
      return merged.hasMoreBefore === true;
    }).finally(() => {
      if (this.historyInflightById.get(sessionId) === task) this.historyInflightById.delete(sessionId);
    });
    this.historyInflightById.set(sessionId, task);
    return task;
  }

  private recordFromPiSession(session: PiSession, options?: { now?: number }): LiveSessionRecord {
    return createRecordFromPiSession(session, this.state.catalog, options);
  }

  private mergeHydratedSession(
    fetched: PiReducerSessionState,
    existing: PiReducerSessionState | undefined,
  ): PiReducerSessionState {
    return mergeHydratedSession(fetched, existing, {
      localSendPending: this.pendingPromptById.has(fetched.sessionId),
    });
  }

  /** Records that a session was just touched — selected, hydrated, or
   *  received an event. Used by the deferred LRU eviction pass to keep
   *  recent activity resident and drop the longest-idle transcript when
   *  the soft cap is exceeded. The clock is a per-process counter rather
   *  than `Date.now()` so tabs hidden across boot still produce a stable
   *  total order. */
  private touchLastAccess(sessionId: PiSessionId) {
    if (!sessionId) return;
    this.lastAccessClock += 1;
    this.lastAccessById.set(sessionId, this.lastAccessClock);
  }

  /**
   * Authoritative commit for `sessions.navigate`. Unlike `commitHydratedSession`,
   * the daemon's active branch is the truth and the old tail must be discarded.
   * `mergeHydratedSession` deliberately preserves the tail for stale-hydrate
   * safety, which would make revert appear not to delete messages.
   */
  private commitNavigationSession(
    hydratedSession: PiReducerSessionState,
    detailInput?: { pending: PiPendingInputSummary | null; sequence: number },
    detailSession?: { messageCount?: unknown },
  ) {
    this.cadence.flush();
    const existing = this.state.reducer.bySession.get(hydratedSession.sessionId);
    // Keep model/thinking from existing if the detail didn't include them,
    // and keep queue if it was pending. Do not keep old messages/parts.
    const session: PiReducerSessionState = existing
      ? {
          ...hydratedSession,
          lastSequence: Math.max(hydratedSession.lastSequence, existing.lastSequence),
          ...(existing.model && !hydratedSession.model ? { model: existing.model } : {}),
          ...(existing.thinking && !hydratedSession.thinking ? { thinking: existing.thinking } : {}),
          queue: existing.queue.steering > 0 || existing.queue.followUp > 0 ? existing.queue : hydratedSession.queue,
        }
      : hydratedSession;
    const reducer: PiReducerState = {
      bySession: new Map(this.state.reducer.bySession),
      lastSequence: new Map(this.state.reducer.lastSequence),
    };
    reducer.bySession.set(session.sessionId, session);
    reducer.lastSequence.set(session.sessionId, session.lastSequence);
    this.hydratedSessionIds.add(session.sessionId);
    this.touchLastAccess(session.sessionId);
    const isSelectedHydrated = this.state.selectedSessionId === session.sessionId;
    const nextFocusPending = isSelectedHydrated
      ? false
      : this.state.focusPending && !this.hydratedSessionIds.has(this.state.selectedSessionId ?? '');
    let nextLoadErrors = this.state.sessionLoadErrorById;
    if (nextLoadErrors.has(session.sessionId)) {
      const updated = new Map(nextLoadErrors);
      updated.delete(session.sessionId);
      nextLoadErrors = updated;
    }
    const catalogLifecycle = catalogLifecycleFromReducer(session.lifecycle);
    let nextCatalog = this.state.catalog;
    if (!nextCatalog.byId.has(session.sessionId)) {
      nextCatalog = upsertStubRecord(nextCatalog, session.sessionId, session.directory, catalogLifecycle);
    }
    nextCatalog = applyHydratedChange(nextCatalog, session.sessionId, true);
    nextCatalog = applyLifecycleChange(nextCatalog, session.sessionId, catalogLifecycle, session.retry);
    if (detailInput) {
      nextCatalog = this.adoptDetailPendingInput(
        nextCatalog,
        session.sessionId,
        session.directory,
        { pending: detailInput.pending },
        detailInput.sequence,
      );
    }
    // Revert truncates the transcript: the detail's total is authoritative
    // for the shortened branch.
    if (detailSession) {
      nextCatalog = applyDetailMessageCount(nextCatalog, session.sessionId, session.directory, detailSession.messageCount);
    }
    const catalogChanged = nextCatalog !== this.state.catalog;
    this.state = {
      ...this.state,
      reducer,
      error: null,
      focusPending: nextFocusPending,
      hydratedSessionIds: new Set(this.hydratedSessionIds),
      sessionLoadErrorById: nextLoadErrors,
      catalog: nextCatalog,
    };
    const topics: string[] = [`session:${session.sessionId}`, TOPIC_CHROME];
    if (catalogChanged) topics.push(TOPIC_CATALOG);
    this.emit(topics);
    this.scheduleIdleEviction();
  }

  /**
   * Hydrate-commit for a full session detail, including its `inputState`
   * observation. Prefer this over `commitHydratedSession` + `sessionFromDetail`
   * at sites that hold the raw detail response.
   */
  private commitSessionDetail(
    detail: Awaited<ReturnType<typeof piClient.getSession>>,
    buffered: readonly PiSessionEvent[] = [],
  ): void {
    this.commitHydratedSession(this.sessionFromDetail(detail), buffered, detailPendingInputOf(detail), detail.session);
  }

  private commitHydratedSession(
    hydratedSession: PiReducerSessionState,
    buffered: readonly PiSessionEvent[] = [],
    detailInput?: { pending: PiPendingInputSummary | null; sequence: number },
    detailSession?: { messageCount?: unknown },
  ) {
    // A committed deletion is authoritative: a late hydrate must not resurrect the row.
    if (this.isDeleted(hydratedSession.sessionId)) return;
    this.cadence.flush();
    const existingSession = this.state.reducer.bySession.get(hydratedSession.sessionId);
    const session = this.mergeHydratedSession(hydratedSession, existingSession);
    if (session.lifecycle === 'busy' || session.lifecycle === 'retry') {
      observeSessionActivityTiming(session.sessionId, 'active');
    }
    let reducer: PiReducerState = {
      bySession: new Map(this.state.reducer.bySession),
      lastSequence: new Map(this.state.reducer.lastSequence),
    };
    reducer.bySession.set(session.sessionId, session);
    reducer.lastSequence.set(session.sessionId, session.lastSequence);
    for (const event of buffered) {
      const result = applyPiEvent(reducer, event);
      reducer = result.state;
      if (result.didApply) this.observeActivity(event);
    }
    this.hydratedSessionIds.add(session.sessionId);
    this.touchLastAccess(session.sessionId);
    const isSelectedHydrated = this.state.selectedSessionId === session.sessionId;
    const nextFocusPending = isSelectedHydrated
      ? false
      : this.state.focusPending && !this.hydratedSessionIds.has(this.state.selectedSessionId ?? '');
    let nextLoadErrors = this.state.sessionLoadErrorById;
    if (nextLoadErrors.has(session.sessionId)) {
      const updated = new Map(nextLoadErrors);
      updated.delete(session.sessionId);
      nextLoadErrors = updated;
    }
    // Connection chrome is owned by the bootstrap / reconnect paths, not
    // by hydration. Treat the merge as a no-op for `connection` so a
    // hydrate completion doesn't unexpectedly flip a `'loading'` window
    // back to `'ready'` ahead of the SSE plug.
    // Catalog row mirrors the reducer: `hydrated` flips to true for the
    // freshly committed transcript; `lifecycle` mirrors whatever the
    // merged reducer now holds. A buffered-event batch is folded into the
    // catalog via the same `applyCatalogFromEvents` path the SSE uses.
    let nextCatalog = this.applyCatalogFromEvents(buffered, reducer);
    if (detailInput) {
      nextCatalog = this.adoptDetailPendingInput(
        nextCatalog,
        session.sessionId,
        session.directory,
        { pending: detailInput.pending },
        detailInput.sequence,
      );
    }
    const reducerSession = reducer.bySession.get(session.sessionId);
    const reducerLifecycle = reducerSession?.lifecycle;
    const catalogLifecycle = reducerLifecycle ? catalogLifecycleFromReducer(reducerLifecycle) : undefined;
    if (!nextCatalog.byId.has(session.sessionId)) {
      nextCatalog = upsertStubRecord(nextCatalog, session.sessionId, session.directory, catalogLifecycle ?? 'idle');
    }
    nextCatalog = applyHydratedChange(nextCatalog, session.sessionId, true);
    if (catalogLifecycle !== undefined) {
      nextCatalog = applyLifecycleChange(nextCatalog, session.sessionId, catalogLifecycle, reducerSession?.retry);
    }
    // The detail's total transcript length is authoritative. Adopting it
    // backfills rows first learned from pending-input stubs or lighter
    // listings, so every surface converges on the same display title.
    if (detailSession) {
      nextCatalog = applyDetailMessageCount(nextCatalog, session.sessionId, session.directory, detailSession.messageCount);
    }
    const catalogChanged = nextCatalog !== this.state.catalog;
    this.state = {
      ...this.state,
      reducer,
      error: null,
      focusPending: nextFocusPending,
      hydratedSessionIds: new Set(this.hydratedSessionIds),
      sessionLoadErrorById: nextLoadErrors,
      catalog: nextCatalog,
    };
    // commitHydratedSession always wraps `hydratedSessionIds` in a new
    // Set; chrome listeners must hear that flip every time. The catalog
    // emit is gated on the reference-stable helpers.
    const hydrateTopics: string[] = [`session:${session.sessionId}`, TOPIC_CHROME, TOPIC_DIALOGS];
    if (catalogChanged) hydrateTopics.push(TOPIC_CATALOG);
    this.emit(hydrateTopics);
    this.scheduleIdleEviction();
  }

  private async hydrate(
    sessionId: string,
    expected: number,
    known?: Awaited<ReturnType<typeof piClient.getSession>>,
    options?: {
      force?: boolean;
      initialHealth?: Extract<PiBootstrapHealth, { state: 'ready' }>;
      initialSessions?: readonly PiSessionListItem[];
      /** First-attach transcript prefetch (or existence-lookup detail)
       *  for this id. Forwarded to bootstrap, which validates it exactly
       *  like a fresh `getSession` read. Unlike `known` (a trusted create
       *  response), this skips no validation. */
      initialDetail?: Awaited<ReturnType<typeof piClient.getSession>>;
    },
  ) {
    if (expected !== this.runtimeGeneration) return;
    // A committed deletion is authoritative: never start (or re-share) a
    // detail fetch for a tombstoned session.
    if (this.isDeleted(sessionId)) return;
    const inflight = this.hydrateInflightById.get(sessionId);
    if (inflight) return inflight;
    const pending = this.hydrateUnshared(sessionId, expected, known, options).finally(() => {
      if (this.hydrateInflightById.get(sessionId) === pending) this.hydrateInflightById.delete(sessionId);
    });
    this.hydrateInflightById.set(sessionId, pending);
    return pending;
  }

  private async hydrateUnshared(
    sessionId: string,
    expected: number,
    known?: Awaited<ReturnType<typeof piClient.getSession>>,
    options?: {
      force?: boolean;
      initialHealth?: Extract<PiBootstrapHealth, { state: 'ready' }>;
      initialSessions?: readonly PiSessionListItem[];
      initialDetail?: Awaited<ReturnType<typeof piClient.getSession>>;
    },
  ) {
    if (expected !== this.runtimeGeneration) return;
    // A deletion committed while this hydrate was queued is authoritative;
    // fetching would only serve a response the commit below must reject.
    if (this.isDeleted(sessionId)) return;
    // Ownership comes from the session's own record (catalog row, then the
    // focused list) so a catalog-known session from another directory can
    // hydrate without a folder focus — the metadata backfill path relies on
    // this when no directory is focused yet.
    const directory = this.resolveSessionDirectory(sessionId) || this.directory();
    const runtimeKey = getRuntimeKey();
    const resident = this.state.reducer.bySession.get(sessionId);
    const residentIsHydrated = Boolean(
      resident && this.hydratedSessionIds.has(sessionId)
    );
    const navGenAtStart = this.navigationGenerationById.get(sessionId) ?? 0;
    if (
      !options?.force
      && this.stream
      && residentIsHydrated
      && !known
    ) {
      // Opening a resident chat is not evidence the transport recovered.
      // A cluster error re-verifies through the owned reconnect path, which
      // commits 'ready' only from a verified health + snapshot + stream.
      if (this.state.connection === 'error' || this.state.connection === 'unavailable') {
        void this.reconnect(sessionId, expected, runtimeKey);
      } else if (this.state.connection === 'ready' && this.state.error) {
        this.state = { ...this.state, error: null };
        this.emitChrome();
      }
      return;
    }
    this.clearSessionLoadError(sessionId);
    const attachedStream = this.stream;
    try {
      if (this.stream) {
        // A detail handed in was fetched by the caller; only one asked for
        // here is known to predate a later change of daemon.
        const asked = known ? undefined : this.ownershipClock;
        const detail = known ?? await piClient.getSession(sessionId, { directory, runtimeKey });
        if (expected !== this.runtimeGeneration) return;
        if (detail.session.id !== sessionId) return;
        // A detail generated by a previous daemon process predates the
        // current stream epoch; committing it would write a foreign cursor.
        if (!this.isResponseEpochCurrent(detail, asked)) return;
        // A deletion committed while the detail request was in flight wins
        // over the response; committing here would resurrect the row.
        if (this.isDeleted(sessionId)) return;
        if ((this.navigationGenerationById.get(sessionId) ?? 0) !== navGenAtStart) return;
        if ((detail.lifecycle === 'busy' || detail.lifecycle === 'retry') && typeof (detail as { runStartedAt?: number }).runStartedAt === 'number') {
          adoptServerRunTiming(detail.session.id, (detail as { runStartedAt: number }).runStartedAt, (detail as { serverNow?: number }).serverNow);
        }
        this.commitSessionDetail(detail);
        return;
      }
      const buffered: PiSessionEvent[] = [];
      let ready = false;
      const streamGeneration = this.streamGeneration + 1;
      this.streamGeneration = streamGeneration;
      const bootstrapCallbackIsCurrent = () => expected === this.runtimeGeneration
        && runtimeKey === getRuntimeKey()
        && streamGeneration === this.streamGeneration;
      const onEvent = (event: PiSessionEvent) => {
        if (!bootstrapCallbackIsCurrent()) return;
        // A draft session's events never enter the buffer that is committed
        // into the reducer and catalog; `apply` routes them to draft listeners.
        if (event.draft === true) this.apply(event);
        else if (!ready) buffered.push(event);
        else this.apply(event);
      };
      const bootstrap = await bootstrapPiDirectory({
        directory,
        selectedSessionId: sessionId,
        runtimeKey,
        ...(options?.initialHealth ? { initialHealth: options.initialHealth } : {}),
        ...(options?.initialSessions ? { initialSessions: options.initialSessions } : {}),
        ...(options?.initialDetail ? { initialDetail: options.initialDetail } : {}),
        onEvent,
        onStreamDisconnect: () => {
          if (bootstrapCallbackIsCurrent()) void this.reconnect(this.state.selectedSessionId ?? sessionId, expected, runtimeKey);
        },
        onStreamReconnect: () => this.markStreamReconnected(expected, runtimeKey, streamGeneration),
        onEpochChange: (epoch) => {
          if (bootstrapCallbackIsCurrent()) this.handleVerifiedEpochChange(epoch);
        },
        onAuthRequired: () => {
          if (bootstrapCallbackIsCurrent()) this.handleStreamAuthRequired();
        },
      });
      if (!bootstrapCallbackIsCurrent()) {
        bootstrap.stream?.dispose();
        return;
      }
      if (bootstrap.phase === 'failed') {
        bootstrap.stream?.dispose();
        throw bootstrap.errors.at(-1)?.error
          ?? new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'The Pi runtime returned an incompatible bootstrap response.');
      }
      const ownRead = bootstrap.reducerState.bySession.get(sessionId);
      if (ownRead && known && bootstrap.streamEpoch) {
        // The answer handed in can come from a daemon that restarted before
        // this stream opened. The bootstrap read the session from the
        // running one, whose lifetime decides which answer is used.
        this.handleVerifiedEpochChange(bootstrap.streamEpoch);
        if (!this.isResponseEpochCurrent(known)) known = undefined;
      }
      const bootstrapTiming = bootstrap.selectedSessionTiming;
      if (
        bootstrapTiming
        && bootstrapTiming.sessionId === sessionId
        && (bootstrapTiming.lifecycle === 'busy' || bootstrapTiming.lifecycle === 'retry')
        && typeof bootstrapTiming.runStartedAt === 'number'
      ) {
        adoptServerRunTiming(
          bootstrapTiming.sessionId,
          bootstrapTiming.runStartedAt,
          bootstrapTiming.serverNow,
        );
      }
      let hydratedSession = known
        ? this.sessionFromDetail(known)
        : ownRead;
      // A detail-sourced hydrate carries its `inputState` observation,
      // ordered by the detail's `lastSequence`. A bootstrap reducer snapshot
      // has no detail behind it and contributes no observation.
      let hydratedInput = known
        ? detailPendingInputOf(known)
        : options?.initialDetail
          ? detailPendingInputOf(options.initialDetail)
          : undefined;
      // The detail's session record carries the authoritative total
      // transcript length for the catalog backfill.
      let detailSessionForCatalog = known?.session ?? options?.initialDetail?.session;
      // Adopt server authoritative timing when the known detail carries it.
      if (known && (known.lifecycle === 'busy' || known.lifecycle === 'retry') && typeof (known as { runStartedAt?: number }).runStartedAt === 'number') {
        adoptServerRunTiming(known.session.id, (known as { runStartedAt: number }).runStartedAt, (known as { serverNow?: number }).serverNow);
      }
      if (!hydratedSession) {
        try {
          const asked = known ? undefined : this.ownershipClock;
          const detail = known ?? await piClient.getSession(sessionId, { directory, runtimeKey });
          if (expected !== this.runtimeGeneration) {
            bootstrap.stream?.dispose();
            return;
          }
          if (this.isDeleted(sessionId)) {
            // The deletion landed while this detail fetch was in flight.
            bootstrap.stream?.dispose();
            return;
          }
          // The detail predates the current stream epoch.
          if (!this.isResponseEpochCurrent(detail, asked)) {
            bootstrap.stream?.dispose();
            return;
          }
          if ((detail.lifecycle === 'busy' || detail.lifecycle === 'retry') && typeof (detail as { runStartedAt?: number }).runStartedAt === 'number') {
            adoptServerRunTiming(detail.session.id, (detail as { runStartedAt: number }).runStartedAt, (detail as { serverNow?: number }).serverNow);
          }
          hydratedInput = detailPendingInputOf(detail);
          hydratedSession = this.sessionFromDetail(detail);
          detailSessionForCatalog = detail.session;
        } catch (error) {
          // Attach the cluster stream even when the requested chat is
          // gone so a stale deep link cannot block the rest of the runtime.
          this.stream = bootstrap.stream;
          ready = true;
          if (expected === this.runtimeGeneration && isInvalidSessionError(error)) {
            // Authoritative missing session: normal deletion cleanup and
            // navigate away (next active session or cleared selection).
            // No per-session load error is retained for the missing id.
            // Buffered live events collected while attaching replay after
            // the tombstone so unrelated sessions survive in order.
            this.handleInvalidSession(sessionId, directory, expected, buffered);
            return;
          }
          if (expected === this.runtimeGeneration && (isSessionScopedRefusal(error) || asError(error).code === 'DAEMON_REQUEST_FAILED')) {
            // Another owner holds this session, its project's sandbox cannot
            // start, its transcript cannot be read, or reading it failed in a
            // daemon that has just answered the list: keep the id selected
            // so the chat surfaces its load error instead of navigating
            // away, and keep the cluster stream. Buffered live events for unrelated sessions still apply.
            if (buffered.length > 0) this.commitEvents(buffered);
            this.failSessionLoad(sessionId, asError(error));
            return;
          }
          bootstrap.stream?.dispose();
          this.stream = null;
          throw error;
        }
      }
      if (hydratedSession.sessionId !== sessionId) {
        bootstrap.stream?.dispose();
        return;
      }
      if (this.isDeleted(sessionId)) {
        bootstrap.stream?.dispose();
        return;
      }
      if ((this.navigationGenerationById.get(sessionId) ?? 0) !== navGenAtStart) {
        bootstrap.stream?.dispose();
        return;
      }
      this.stream = bootstrap.stream;
      // Events that arrived while the detail was loading go through the
      // same path as live ones, after the detail: applied directly they
      // would skip project-stream epoch checks, stream ownership and
      // `session.moved`, and a project daemon's sequence would be taken for
      // a main-daemon position.
      this.commitHydratedSession(hydratedSession, [], hydratedInput, detailSessionForCatalog);
      if (buffered.length > 0) this.commitEvents(buffered);
      ready = true;
    } catch (error) {
      if (expected !== this.runtimeGeneration) return;
      if (isInvalidSessionError(error)) {
        // Authoritative missing session: normal deletion cleanup and navigate
        // away (next active session or cleared selection). No per-session
        // load error is retained for the missing id.
        this.handleInvalidSession(sessionId, directory, expected);
        return;
      }
      if (isSessionScopedRefusal(error)) {
        // Another owner holds this session, its project's sandbox cannot
        // start, or its transcript cannot be read: keep the id selected so
        // the chat surfaces its load error instead of navigating away. None
        // is a connection failure.
        this.failSessionLoad(sessionId, asError(error));
        return;
      }
      if (isSessionRuntimeConflictError(error)) {
        try {
          const asked = this.ownershipClock;
          const detail = await piClient.getSession(sessionId, { directory, runtimeKey });
          if (expected !== this.runtimeGeneration) return;
          if (detail.session.id !== sessionId) return;
          if (this.isDeleted(sessionId)) return;
          if (!this.isResponseEpochCurrent(detail, asked)) return;
          if ((this.navigationGenerationById.get(sessionId) ?? 0) !== navGenAtStart) return;
          if ((detail.lifecycle === 'busy' || detail.lifecycle === 'retry') && typeof (detail as { runStartedAt?: number }).runStartedAt === 'number') {
            adoptServerRunTiming(detail.session.id, (detail as { runStartedAt: number }).runStartedAt, (detail as { serverNow?: number }).serverNow);
          }
          this.commitSessionDetail(detail);
        } catch (retryError) {
          if (expected !== this.runtimeGeneration) return;
          this.failSessionLoad(sessionId, asError(retryError));
        }
        return;
      }
      // The attached stream owns cluster liveness and only clears
      // `connection: 'error'` on a health transition. A detail fetch that
      // fails while that stream is still attached (e.g. a resume-time
      // restore racing a waking network) fails this chat only; reporting it
      // cluster-wide would latch the error behind a healthy stream.
      if (
        attachedStream
        && this.stream === attachedStream
        && asError(error).code !== 'DAEMON_AUTH_FAILED'
      ) {
        this.failSessionLoad(sessionId, asError(error));
        return;
      }
      this.reportError(error);
    }
  }

  private markStreamReconnected(expected: number, runtimeKey: string, streamGeneration: number) {
    if (
      expected !== this.runtimeGeneration
      || runtimeKey !== getRuntimeKey()
      || streamGeneration !== this.streamGeneration
    ) return;
    this.streamReadyRevision += 1;
    if (this.state.connection === 'ready' && !this.state.error) {
      // Stream health is NOT baseline proof. If reconnect-recovery
      // obligations are parked (failed scopes after exhausting the retry
      // cycle), a healthy stream re-queues them — it never clears or
      // supersedes them.
      if (this.recoveryDirectories.size > 0 || this.recoveryResidents.size > 0) {
        this.recoveryAttempt = 0;
        void this.runSyncRecovery();
      }
      return;
    }
    this.recordClusterConnectionChange('ready');
    this.state = { ...this.state, connection: 'ready', error: null };
    this.emitChrome();
  }

  private async reconnect(sessionId: string, expected: number, runtimeKey: string) {
    if (this.recovering || expected !== this.runtimeGeneration) return;
    this.recovering = true;
    this.cadence.flush();
    const disconnectedStream = this.stream;
    const readyRevision = this.streamReadyRevision;
    const replacementStreamGeneration = this.streamGeneration + 1;
    const cursorAtReconnect = this.streamCursor();
    const callbackIsCurrent = () => expected === this.runtimeGeneration
      && runtimeKey === getRuntimeKey()
      && (
        this.streamGeneration === replacementStreamGeneration
        || (
          this.streamGeneration === replacementStreamGeneration - 1
          && readyRevision === this.streamReadyRevision
        )
      );
    let authRequired = false;
    try {
      // The daemon marks a snapshot with `resync: true` exactly when the
      // requested replay cursor could not be served (window expired or a
      // daemon restart reset the sequence). Observing it means the replay
      // does NOT cover the disconnect gap and recovery is required.
      let resyncObserved = false;
      const result = await reconnectPiSession({
        directory: this.directory(),
        sessionId,
        runtimeKey,
        lastKnownSequence: cursorAtReconnect,
        streamEpoch: this.streamEpoch ?? undefined,
        ...(this.projectEventCursor ? { cursor: this.projectEventCursor } : {}),
        onEvent: (event) => {
          if (!callbackIsCurrent()) return;
          if (
            !resyncObserved
            && event.name === 'session.snapshot'
            && (event.payload as { snapshot?: { resync?: boolean } })?.snapshot?.resync === true
          ) {
            resyncObserved = true;
            // Replay miss: reconcile every known directory catalog and the
            // residents hydrated at this point. Selected session first,
            // bounded concurrency; failed scopes keep a retry obligation.
            this.queueSyncRecovery({ directories: 'all-known', residents: this.hydratedSessionIds });
            // The replay missed events, so a draft listener may have missed
            // its draft's reports or the runtime's end: start the draft over.
            this.emitDraftReset();
          }
          this.apply(event);
        },
        onStreamDisconnect: () => {
          if (callbackIsCurrent()) void this.reconnect(this.state.selectedSessionId ?? sessionId, expected, runtimeKey);
        },
        onStreamReconnect: () => this.markStreamReconnected(expected, runtimeKey, replacementStreamGeneration),
        onAuthRequired: () => {
          if (!callbackIsCurrent()) return;
          authRequired = true;
          this.handleStreamAuthRequired();
        },
        onEpochChange: (epoch) => {
          if (!callbackIsCurrent()) return;
          // The transport only reports a stream-lifetime change after an
          // authoritative health probe verified it against the live daemon.
          // A restarted daemon may send no frame at all for a session it no
          // longer holds, so this can be the only signal: reset the old
          // lifetime's transcripts and cursors (they cannot be merged with
          // the new sequence space) and recover from the new daemon.
          this.handleVerifiedEpochChange(epoch);
        },
      });
      if (expected !== this.runtimeGeneration || runtimeKey !== getRuntimeKey()) {
        result.stream?.dispose();
        return;
      }
      if (readyRevision !== this.streamReadyRevision) {
        result.stream?.dispose();
        return;
      }
      if (result.phase === 'ready') {
        if (typeof result.runStartedAt === 'number') {
          adoptServerRunTiming(sessionId, result.runStartedAt, result.serverNow);
        }
        // Verified epoch change via health: the new daemon's sequence space
        // is unrelated to the old one. Reset residents and cursors BEFORE
        // merging the lower snapshot baseline so it is accepted, and queue
        // full recovery (catalogs + former residents). Optimistic UI state
        // (pending prompts, drafts, attachments, navigation) is preserved.
        let epochChanged = false;
        if (typeof result.epoch === 'string' && result.epoch.length > 0 && this.streamEpoch !== result.epoch) {
          epochChanged = this.applyVerifiedEpochChange(result.epoch) !== null;
        }
        disconnectedStream?.dispose();
        this.streamGeneration = replacementStreamGeneration;
        this.stream = result.stream;
        // A selected session on a project daemon was read under that
        // daemon's epoch: merge it only when that epoch is current, after
        // resetting state the session carried from another daemon.
        // A read-only detail (disk history while the project's sandbox
        // cannot run) is committed only while no project stream numbers the
        // session, and binds it to none. A main-daemon detail means the
        // session's live state is the main daemon's now: state a project
        // daemon numbered is reset before the merge.
        const sessionStream = result.sessionStream;
        const rejectedStreamSession = (
          result.readOnlyDetail
            ? this.projectStreamBySession.has(sessionId)
            : sessionStream !== undefined && !this.isStreamEpochCurrent(sessionStream.stream, sessionStream.epoch)
        )
          ? sessionId
          : null;
        if (!result.readOnlyDetail && rejectedStreamSession === null) this.moveSessionToStream(sessionId, sessionStream?.stream);
        const reducer: PiReducerState = {
          bySession: new Map(this.state.reducer.bySession),
          lastSequence: new Map(this.state.reducer.lastSequence),
        };
        const mergedSessionIds: PiSessionId[] = [];
        const settledSessionIds: PiSessionId[] = [];
        for (const [sId, sState] of result.reducerState.bySession.entries()) {
          if (sId === rejectedStreamSession) continue;
          const previous = reducer.bySession.get(sId);
          const merged = this.mergeHydratedSession(sState, previous);
          reducer.bySession.set(sId, merged);
          reducer.lastSequence.set(sId, merged.lastSequence);
          this.touchLastAccess(sId);
          mergedSessionIds.push(sId);
          if (
            (previous?.lifecycle === 'busy' || previous?.lifecycle === 'retry')
            && merged.lifecycle !== 'busy'
            && merged.lifecycle !== 'retry'
          ) {
            settledSessionIds.push(sId);
          }
        }
        for (const sId of mergedSessionIds) this.hydratedSessionIds.add(sId);
        // The resumed cursor can skip lifecycle events the snapshot already
        // covers, so the snapshot is the only settle signal: mirror each
        // merged session into its catalog row, as a hydrate commit does.
        let reconnectCatalog = this.state.catalog;
        for (const sId of mergedSessionIds) {
          const merged = reducer.bySession.get(sId);
          if (!merged) continue;
          reconnectCatalog = applyLifecycleChange(reconnectCatalog, sId, catalogLifecycleFromReducer(merged.lifecycle), merged.retry);
        }
        const catalogChanged = reconnectCatalog !== this.state.catalog;
        this.recordClusterConnectionChange('ready');
        this.state = {
          ...this.state,
          reducer,
          connection: 'ready',
          error: null,
          hydratedSessionIds: new Set(this.hydratedSessionIds),
          ...(catalogChanged ? { catalog: reconnectCatalog } : {}),
        };
        const reconnectTopics: string[] = [TOPIC_CHROME, TOPIC_DIALOGS];
        for (const id of mergedSessionIds) reconnectTopics.push(`session:${id}`);
        if (catalogChanged || epochChanged) reconnectTopics.push(TOPIC_CATALOG);
        this.emit(reconnectTopics);
        // After every reconnect, re-read the global pending-input list:
        // replay may have missed the `session.input` frames from the gap.
        // Non-blocking; failure keeps prior state for the next trigger.
        // A replay miss or epoch change already queued a bounded recovery
        // above, which re-reads it as well (coalesced into one request).
        this.refreshPendingInputList();
        // Catch-up policy is replay-driven, not unconditional. A contiguous
        // same-epoch replay from this client's own cursor covers every event
        // it missed, so residents and catalogs need no reload. A replay miss
        // (`resync` snapshot) or epoch change already queued a bounded
        // recovery of known directory catalogs and affected residents above.
        for (const sId of settledSessionIds) this.promoteSession(sId, 'settled');
        // A send the daemon accepted keeps the row busy through the merge
        // above; an idle snapshot is only a hint for it. Confirm from a
        // detail read taken after acceptance, as an idle listing does.
        for (const sId of mergedSessionIds) {
          if (!this.pendingPromptById.has(sId)) continue;
          const generation = this.promptGenerationById.get(sId);
          if (generation === undefined || this.acceptedPromptGenerationById.get(sId) !== generation) continue;
          const snapshotLifecycle = result.reducerState.bySession.get(sId)?.lifecycle;
          if (snapshotLifecycle === 'busy' || snapshotLifecycle === 'retry') continue;
          this.reconcileAcceptedPromptFromList(sId);
        }
        this.scheduleIdleEviction();
        if (epochChanged) this.publishSyncRecoveryState();
      } else if (!authRequired) {
        this.reportError(new PiRequestError(result.error?.code ?? 'DAEMON_UNAVAILABLE', result.error?.message));
      }
    } finally { this.recovering = false; }
  }
  private apply(event: PiSessionEvent) {
    if (typeof event.cursor === 'string' && event.cursor.length > 0) this.projectEventCursor = event.cursor;
    // A draft session's events stay out of the session list and transcripts.
    if (event.draft === true) {
      this.emitDraftEvent(event);
      return;
    }
    this.cadence.push(event);
  }

  private observeActivity(event: PiSessionEvent) {
    if (event.name === 'session.lifecycle') {
      const isRunning = event.payload.state === 'busy' || event.payload.state === 'retry';
      if (isRunning && typeof (event.payload as { runStartedAt?: number }).runStartedAt === 'number') {
        adoptServerRunTiming(
          event.sessionId,
          (event.payload as { runStartedAt: number }).runStartedAt,
          (event.payload as { serverNow?: number }).serverNow,
        );
      }
      this.promoteSession(event.sessionId, isRunning ? 'active' : 'settled', {
        notification: !isRunning && (event.payload.state === 'idle' || event.payload.state === 'error')
          ? {
              kind: event.payload.state === 'error' ? 'error' : 'completion',
              sequence: event.sequence,
              directory: event.directory,
            }
          : undefined,
      });
    } else if (event.name === 'session.snapshot') {
      const snapshot = event.payload.snapshot as {
        isStreaming?: boolean;
        lifecycle?: PiSessionLifecycleState;
        runStartedAt?: number;
        serverNow?: number;
      };
      const isRunning = snapshot.lifecycle === 'busy'
        || snapshot.lifecycle === 'retry'
        || snapshot.isStreaming === true;
      if (isRunning && typeof snapshot.runStartedAt === 'number') {
        adoptServerRunTiming(event.sessionId, snapshot.runStartedAt, snapshot.serverNow);
      }
      this.promoteSession(event.sessionId, isRunning ? 'active' : 'settled');
    } else if (event.name === 'assistant.message.start') {
      this.promoteSession(event.sessionId, 'active');
    } else if (event.name === 'session.interrupted') {
      this.promoteSession(event.sessionId, 'settled');
    } else if (event.name === 'session.openUrl') {
      this.emitOpenRequest(event);
    } else if (event.name === 'session.error') {
      this.promoteSession(event.sessionId, 'settled', {
        notification: {
          kind: 'error',
          sequence: event.sequence,
          directory: event.directory,
          error: { code: event.payload.code, message: event.payload.message },
        },
      });
    }
  }

  /**
   * Drop pre-echo markers from resident rows, cloning only marked
   * sessions. Same-runtime cluster rebuilds keep `bySession` references
   * while prompt tracking resets, so a stale marker must not survive them.
   * Full runtime resets (`resetForRuntime` / `clear` / `dispose`) and epoch
   * changes replace the reducer wholesale and need no strip.
   */
  private stripAwaitingPromptEchoMarkers(): void {
    let nextBySession: Map<PiSessionId, PiReducerSessionState> | null = null;
    for (const [id, session] of this.state.reducer.bySession) {
      if (session.awaitingPromptEcho === undefined) continue;
      if (!nextBySession) nextBySession = new Map(this.state.reducer.bySession);
      nextBySession.set(id, { ...session, awaitingPromptEcho: undefined });
    }
    if (!nextBySession) return;
    this.state = { ...this.state, reducer: { ...this.state.reducer, bySession: nextBySession } };
  }

  private notePromptProgress(event: PiSessionEvent) {
    if (
      event.name === 'assistant.message.start'
      || (event.name === 'session.lifecycle' && (event.payload.state === 'busy' || event.payload.state === 'retry'))
    ) {
      this.pendingPromptById.delete(event.sessionId);
      return;
    }
    if (
      event.name === 'session.error'
      || event.name === 'session.interrupted'
      || (event.name === 'session.lifecycle' && event.payload.state !== 'busy' && event.payload.state !== 'retry')
    ) {
      this.pendingPromptById.delete(event.sessionId);
    }
  }

  private retainPendingPrompt(working: PiReducerState, sessionId: PiSessionId): PiReducerState {
    if (!this.pendingPromptById.has(sessionId)) return working;
    const session = working.bySession.get(sessionId);
    if (!session || session.lifecycle === 'busy' || session.lifecycle === 'retry') return working;
    const bySession = new Map(working.bySession);
    bySession.set(sessionId, { ...session, lifecycle: 'busy' });
    return { ...working, bySession };
  }

  private promoteSession(
    sessionId: PiSessionId,
    phase: 'active' | 'settled',
    options?: {
      notifyIfSettled?: boolean
      reorder?: boolean
      notification?: {
        kind: 'completion' | 'error'
        sequence: number
        directory?: string
        error?: { code?: string; message?: string }
      }
    },
  ) {
    const previous = this.activityPhaseById.get(sessionId);
    this.activityPhaseById.set(sessionId, phase);
    observeSessionActivityTiming(sessionId, phase);
    if (options?.reorder) observeSessionActivityEvent(sessionId, phase);
    const notification = options?.notification;
    const shouldNotify = phase === 'settled'
      && previous === 'active'
      && (options?.notifyIfSettled || notification !== undefined);
    if (!shouldNotify) return;

    const directory = notification?.directory
      ?? this.state.catalog.byId.get(sessionId)?.directory
      ?? this.state.directory
      ?? undefined;
    if (this.state.selectedSessionId !== sessionId) {
      notifySessionTurnComplete(
        sessionId,
        directory,
        notification?.kind === 'error' ? { error: notification.error ?? {} } : undefined,
      );
    }
    if (notification) {
      dispatchSessionNotification({
        sessionId,
        directory,
        sequence: notification.sequence,
        kind: notification.kind,
        title: this.state.catalog.byId.get(sessionId)?.title,
      });
    }
  }

  private touchSessionList(sessionId: PiSessionId) {
    const index = this.state.sessions.findIndex((item) => item.session.id === sessionId);
    if (index < 0) return;
    const now = Date.now();
    const current = this.state.sessions[index];
    if (!current) return;
    const next = this.state.sessions.slice();
    next.splice(index, 1);
    next.unshift({
      ...current,
      updatedAt: now,
      session: { ...current.session, updatedAt: now },
    });
    this.state = { ...this.state, sessions: next };
  }

  private requestProviderCatalogRefresh(directory: string, recordMutation = true) {
    if (recordMutation) {
      const revision = (this.providerRefreshRevisionByDirectory.get(directory) ?? 0) + 1;
      this.providerRefreshRevisionByDirectory.set(directory, revision);
    }
    if (this.providerRefreshTaskByDirectory.has(directory)) return;

    const expectedRuntimeGeneration = this.runtimeGeneration;
    let completedRevision = 0;
    const task = (async () => {
      while (expectedRuntimeGeneration === this.runtimeGeneration) {
        const targetRevision = this.providerRefreshRevisionByDirectory.get(directory) ?? 0;
        if (targetRevision <= completedRevision) return;
        try {
          await useConfigStore.getState().loadProviders({ directory, source: 'extension.catalog' });
        } finally {
          // Failure preserves the prior provider snapshot. Mark this revision
          // handled so a broken provider does not create an unbounded retry loop.
          completedRevision = targetRevision;
        }
      }
    })().catch(() => {
      // `loadProviders` normally reports failure in store state. Keep this
      // guard for injected/runtime implementations that reject instead.
    }).finally(() => {
      if (this.providerRefreshTaskByDirectory.get(directory) !== task) return;
      this.providerRefreshTaskByDirectory.delete(directory);
      const currentRevision = this.providerRefreshRevisionByDirectory.get(directory) ?? 0;
      if (
        (expectedRuntimeGeneration !== this.runtimeGeneration && currentRevision > 0)
        || currentRevision > completedRevision
      ) {
        this.requestProviderCatalogRefresh(directory, false);
      }
    });
    this.providerRefreshTaskByDirectory.set(directory, task);
  }

  private restoreTranscript(sessionId: PiSessionId) {
    if (!sessionId || this.restoringTranscriptById.has(sessionId)) return;
    // Without a folder there is nowhere to read from yet, as with a draft's
    // session on a new install; opening the session reads it.
    if (!this.resolveSessionDirectory(sessionId) && !this.state.directory) return;
    this.restoringTranscriptById.add(sessionId);
    const expected = this.runtimeGeneration;
    // Force the fetch: a live event may already have created a one-turn
    // resident row, which would otherwise look like a warm transcript and
    // skip getSession. Overlay still unions the JSONL log onto that turn.
    void this.hydrate(sessionId, expected, undefined, { force: true }).finally(() => {
      this.restoringTranscriptById.delete(sessionId);
    });
  }

  private commitEvents(events: readonly PiSessionEvent[]) {
    if (events.length === 0) return;
    const moves: ReturnType<PiSessionStore['resetMovedSessionState']>[] = [];
    this.commitEventBatch(events, moves);
    // Sessions reset because their owning daemon changed publish and
    // re-fetch once the batch has committed.
    for (const move of moves) this.finishMovedSessions(move);
  }

  private commitEventBatch(events: readonly PiSessionEvent[], moves: ReturnType<PiSessionStore['resetMovedSessionState']>[]) {
    let working = this.state.reducer;
    let applied = false;
    let touched = false;
    const restoreIds = new Set<PiSessionId>();
    const touchedSessionIds = new Set<PiSessionId>();
    const extensionCatalogChanges = new Map<string, { providers: boolean; resources: boolean; commands: boolean }>();
    // Events accepted this batch mirror into the catalog; rejected, skipped,
    // and tombstoned events must not (see applyCatalogFromEvents).
    const acceptedEvents: PiSessionEvent[] = [];
    const surfaceDismissals: ExtensionSurfaceDismissal[] = [];
    const deletedIds = new Map<PiSessionId, string>();
    const deletedInBatchByEpoch = new Map<string | undefined, Set<PiSessionId>>();
    for (const event of events) {
      if (event.name !== 'session.deleted') continue;
      const epoch = typeof event.streamEpoch === 'string' && event.streamEpoch.length > 0
        ? event.streamEpoch
        : undefined;
      const ids = deletedInBatchByEpoch.get(epoch) ?? new Set<PiSessionId>();
      ids.add(event.sessionId);
      deletedInBatchByEpoch.set(epoch, ids);
    }
    let epochChangedResidents: Set<PiSessionId> | null = null;
    // Drop sessions whose owning daemon changed, from both the committed
    // state and this batch's work.
    const resetInBatch = (ids: readonly PiSessionId[]) => {
      if (ids.length === 0) return;
      const idSet = new Set(ids);
      moves.push(this.resetMovedSessionState(ids));
      for (const id of ids) {
        working = withoutReducerSession(working, id);
        restoreIds.delete(id);
        touchedSessionIds.delete(id);
      }
      for (let i = acceptedEvents.length - 1; i >= 0; i -= 1) {
        if (idSet.has(acceptedEvents[i].sessionId)) acceptedEvents.splice(i, 1);
      }
    };
    for (const event of events) {
      const eventStream = projectStreamOf(event);
      if (event.name === 'session.moved') {
        // A server notice that the session changed daemons: its live state
        // is numbered by the old owner, so drop it and re-fetch.
        resetInBatch([event.sessionId]);
        this.projectStreamBySession.delete(event.sessionId);
        this.noteSessionOwnerChange(event.sessionId, true);
        continue;
      }
      const eventEpoch = typeof event.streamEpoch === 'string' && event.streamEpoch.length > 0
        ? event.streamEpoch
        : undefined;
      if (eventStream !== undefined) {
        // A project daemon's frame: checked against that stream's epoch,
        // never the main one. Its restart resets only its own sessions.
        if (!eventEpoch) continue;
        if (!this.acceptProjectStreamEpoch(eventStream, eventEpoch, event.name === 'session.snapshot' ? resetInBatch : undefined)) continue;
        if (this.projectStreamBySession.get(event.sessionId) !== eventStream) {
          if (this.hasSessionLiveState(event.sessionId, working)) resetInBatch([event.sessionId]);
          this.projectStreamBySession.set(event.sessionId, eventStream);
          this.noteSessionOwnerChange(event.sessionId);
        }
      } else {
        // Verified stream-epoch handling. Events stamped with a retired epoch
        // were emitted by a displaced daemon lifetime — rejected wholesale,
        // snapshots included, so a stale frame can never downgrade the
        // baseline. Events stamped with a new unseen epoch are emitted by a
        // restarted daemon: only a snapshot may establish the new epoch
        // baseline; any other old/new-epoch event is rejected.
        // Once an epoch-capable daemon establishes its lifetime, every live
        // frame must identify that lifetime. Marker-less late frames cannot be
        // proven current and are rejected rather than merged into the baseline.
        if (!eventEpoch && this.streamEpoch !== null) continue;
        if (eventEpoch && this.retiredStreamEpochs.has(eventEpoch)) continue;
        if (eventEpoch && this.streamEpoch !== null && eventEpoch !== this.streamEpoch) {
          if (event.name !== 'session.snapshot') continue;
          this.adoptStreamEpoch(eventEpoch);
          const previousResidents = this.resetForEpochChange();
          // The reset discards the batch's old-epoch work: cursors and rows
          // from the previous lifetime are incompatible with the new one.
          working = createReducerState();
          restoreIds.clear();
          if (epochChangedResidents) {
            for (const resident of previousResidents) epochChangedResidents.add(resident);
          } else {
            epochChangedResidents = previousResidents;
          }
          touchedSessionIds.clear();
          extensionCatalogChanges.clear();
          // Deletions accepted from the displaced epoch must not commit after
          // the reducer baseline resets to the new daemon lifetime.
          deletedIds.clear();
          acceptedEvents.length = 0;
          applied = false;
          touched = false;
        }
        if (eventEpoch) this.adoptStreamEpoch(eventEpoch);
        // A main frame for a session last numbered by a project daemon: the
        // session came back to the main daemon without a notice.
        if (this.projectStreamBySession.has(event.sessionId)) {
          resetInBatch([event.sessionId]);
          this.projectStreamBySession.delete(event.sessionId);
          this.noteSessionOwnerChange(event.sessionId);
        }
      }
      // Tombstone filter. Once a deletion is committed — by the local
      // initiator or an earlier echo — every later event for that session is
      // stale. Epoch handling runs first so an establishing snapshot still
      // advances the daemon lifetime even when its session remains deleted.
      if (this.deletedSessionIds.has(event.sessionId)) continue;
      // Authoritative deletion bypasses transcript restore and activity promotion. The reducer
      // already tombstones the row and advances the cursor; the catalog/session cleanup below
      // reuses the shared deletion commit so late completions cannot resurrect it.
      if (event.name === 'session.deleted') {
        const result = applyPiEvent(working, event);
        working = result.state;
        if (!result.didApply) continue;
        applied = true;
        touchedSessionIds.add(event.sessionId);
        acceptedEvents.push(event);
        // Track directory for scoped persisted cleanup; do not restore or promote.
        deletedIds.set(event.sessionId, event.directory);
        // Drop any pending restore for this session; a hydrate started before the deletion
        // must not repopulate the transcript after the tombstone lands.
        restoreIds.delete(event.sessionId);
        this.restoringTranscriptById.delete(event.sessionId);
        continue;
      }
      // A later event in this same batch deletes this session; the batch's
      // end state is deletion, so pre-deletion events must not apply into
      // the reducer (where they would briefly resurrect the row) or mirror
      // catalog state that the deletion commit is about to remove.
      if (deletedInBatchByEpoch.get(eventEpoch)?.has(event.sessionId)) continue;
      const missingBefore = !working.bySession.has(event.sessionId);
      const hadCursor = (working.lastSequence.get(event.sessionId) ?? -1) >= 0;
      const dismissed = event.name === 'extension.custom.dismiss'
        ? working.bySession.get(event.sessionId)?.extensionSurfaces?.get(event.payload.surfaceId)
        : undefined;
      const result = applyPiEvent(working, event);
      working = result.state;
      if (!result.didApply) continue;
      acceptedEvents.push(event);
      if (dismissed && event.name === 'extension.custom.dismiss') {
        surfaceDismissals.push({ sessionId: event.sessionId, reason: event.payload.reason, surface: dismissed });
      }
      if (missingBefore && hadCursor) restoreIds.add(event.sessionId);
      if (event.name === 'session.snapshot') restoreIds.add(event.sessionId);
      applied = true;
      touchedSessionIds.add(event.sessionId);
      if (event.name === 'extension.catalog') {
        const previous = extensionCatalogChanges.get(event.directory) ?? {
          providers: false,
          resources: false,
          commands: false,
        };
        extensionCatalogChanges.set(event.directory, {
          providers: previous.providers || event.payload.providers === true,
          resources: previous.resources || event.payload.resources === true,
          commands: previous.commands || event.payload.commands === true,
        });
      }
      this.notePromptProgress(event);
      // A terminal prompt event abandons the pre-echo window: the busy state
      // no longer belongs to an unborn turn. Lifecycle busy and an assistant
      // `assistant.message.start` must not clear (they can arrive before the
      // echo). Once the echoed user message (or a snapshot containing it) is
      // applied the selector already reads false; drop the marker then too so
      // it does not cost a transcript scan on every streamed token.
      const terminalPromptEvent = event.name === 'session.error'
        || event.name === 'session.interrupted'
        || (event.name === 'session.lifecycle' && event.payload.state !== 'busy' && event.payload.state !== 'retry');
      const mayCarryEcho = (event.name === 'assistant.message.start' && event.payload.role === 'user')
        || event.name === 'session.snapshot';
      if (terminalPromptEvent || mayCarryEcho) {
        const settledSession = working.bySession.get(event.sessionId);
        if (
          settledSession?.awaitingPromptEcho !== undefined
          && (terminalPromptEvent || !selectAwaitingPromptEcho(settledSession))
        ) {
          const bySession = new Map(working.bySession);
          bySession.set(event.sessionId, { ...settledSession, awaitingPromptEcho: undefined });
          working = { ...working, bySession };
        }
      }
      if (
        this.pendingPromptById.has(event.sessionId)
        && event.name === 'session.snapshot'
        && !event.payload.snapshot.isStreaming
      ) {
        working = this.retainPendingPrompt(working, event.sessionId);
        this.promoteSession(event.sessionId, 'active');
        continue;
      }
      this.observeActivity(event);
      // Touch last-access for every accepted event so the LRU clock
      // reflects a busy session even when the user is not looking at
      // it. Promotions and live-tail events make the session "recent"
      // enough to survive eviction until it goes idle again.
      this.lastAccessClock += 1;
      this.lastAccessById.set(event.sessionId, this.lastAccessClock);
      touched = true;
    }
    if (!applied) {
      if (epochChangedResidents) {
        // The epoch transition itself is authoritative even when the
        // establishing snapshot is a reducer no-op. Publish the reset and
        // queue recovery rather than leaving stale hydration claims behind.
        this.state = {
          ...this.state,
          reducer: working,
          hydratedSessionIds: new Set(this.hydratedSessionIds),
        };
        this.emit([TOPIC_CHROME, TOPIC_CATALOG, ...[...epochChangedResidents].map((id) => `session:${id}`)]);
        this.queueSyncRecovery({ directories: 'all-known', residents: epochChangedResidents });
      }
      return;
    }
    this.state = {
      ...this.state,
      reducer: working,
      ...(epochChangedResidents ? { hydratedSessionIds: new Set(this.hydratedSessionIds) } : {}),
    };
    // Commit authoritative deletions through the shared path so catalog,
    // sessions, selection, and persisted drafts stay consistent and the
    // tombstone guards late completions. The reducer already carries each
    // deletion cursor; `commitDeletion` preserves it.
    for (const [deletedId, deletedDirectory] of deletedIds) {
      this.commitDeletion(deletedId, deletedDirectory);
    }
    // Only events that can change a row's lifecycle order a listing's
    // `live` observation. A text/tool delta newer than the list says nothing
    // new about lifecycle (and does not flip a cold row), so it must not
    // reject a still-accurate busy observation of a streaming session.
    for (const event of acceptedEvents) {
      if (!affectsCatalogLifecycle(event)) continue;
      if (Number.isSafeInteger(event.sequence) && (this.lifecycleSequenceById.get(event.sessionId) ?? -1) < event.sequence) {
        this.lifecycleSequenceById.set(event.sessionId, event.sequence);
      }
    }
    // Mirror accepted events into the catalog. Lifecycle transitions flip
    // a row's `lifecycle`; `session.updated` and the first remote user
    // message fill title. Last-prompt recency is owned by `prompt()` locally
    // and by user-message starts from other devices. Only events accepted
    // this batch mirror — a tombstoned or same-batch-deleted session, or a
    // stale-epoch event, must not resurrect a catalog row here.
    const nextCatalog = this.applyCatalogFromEvents(acceptedEvents, working);
    const catalogChanged = nextCatalog !== this.state.catalog;
    for (const event of acceptedEvents) {
      if (event.name === 'session.archive') {
        // The server's archive store decides; re-list only when this
        // client's row disagrees (its own optimistic change already agrees).
        const row = nextCatalog.byId.get(event.sessionId);
        if (row && row.archived !== event.payload.archived) this.scheduleRemoteSendRefresh(row.directory || event.directory);
        continue;
      }
      const isSend = (event.name === 'assistant.message.start' && event.payload.role === 'user') || event.name === 'session.bash';
      if (!isSend) continue;
      const row = nextCatalog.byId.get(event.sessionId);
      if (row?.archived) this.scheduleRemoteSendRefresh(row.directory || event.directory);
    }
    // Live-only pending-input transitions: walk the accepted `session.input`
    // events per session in order, starting from the pre-batch catalog value
    // and normalizing each payload the same way the catalog does (malformed
    // summaries are unknown and change nothing). `opened` fires on
    // null/unknown -> non-null, `cleared` on non-null -> null; staying
    // non-null (count/`since` changes, duplicate opens) emits nothing. When
    // the walk's final state disagrees with the committed row (gating
    // rejected some events), fall back to the endpoint comparison for that
    // session so no spurious transitions emit. Snapshots, list rows, and
    // details take no part — only the live event path emits here (row
    // deletion emits `cleared` through `commitDeletion`; a verified epoch
    // change emits `cleared` through `resetForEpochChange`).
    const pendingInputTransitions: PendingInputTransition[] = [];
    if (catalogChanged) {
      const prevCatalog = this.state.catalog;
      const inputEventsBySession = new Map<PiSessionId, PiSessionEvent[]>();
      for (const event of acceptedEvents) {
        if (event.name !== 'session.input') continue;
        const list = inputEventsBySession.get(event.sessionId);
        if (list) list.push(event);
        else inputEventsBySession.set(event.sessionId, [event]);
      }
      for (const [sessionId, sessionEvents] of inputEventsBySession) {
        const committed = nextCatalog.byId.get(sessionId);
        // A removed row is owned by the deletion path (`commitDeletion`
        // already emitted `cleared` when it was pending).
        if (!committed) continue;
        const prev = prevCatalog.byId.get(sessionId)?.pendingInput;
        const next = committed.pendingInput;
        let current = prev;
        const walked: PendingInputTransition[] = [];
        for (const event of sessionEvents) {
          if (event.name !== 'session.input') continue;
          const raw = (event.payload as { pending?: unknown }).pending;
          const normalized = raw === null
            ? null
            : isValidPendingInputSummary(raw)
              ? (raw as PiPendingInputSummary)
              : undefined;
          if (normalized === undefined) continue;
          const rawServerNow = (event.payload as { serverNow?: unknown }).serverNow;
          const eventServerNow = typeof rawServerNow === 'number'
            && Number.isFinite(rawServerNow)
            && rawServerNow > 0
            ? rawServerNow
            : undefined;
          const wasOpen = current != null;
          const isOpen = normalized != null;
          if (!wasOpen && isOpen && normalized) {
            walked.push({
              type: 'opened',
              sessionId,
              directory: committed.directory ?? event.directory,
              pending: normalized,
              ...(eventServerNow !== undefined ? { serverNow: eventServerNow } : {}),
            });
          } else if (wasOpen && !isOpen) {
            walked.push({
              type: 'cleared',
              sessionId,
              directory: committed.directory ?? event.directory,
              pending: null,
            });
          }
          current = normalized;
        }
        if (!pendingInputEqual(current, next)) {
          // Gating dropped an event (or the catalog normalized
          // differently): fall back to the endpoint comparison.
          const wasOpen = prev != null;
          const isOpen = next != null;
          if (!wasOpen && isOpen && next) {
            pendingInputTransitions.push({
              type: 'opened',
              sessionId,
              directory: committed.directory,
              pending: next,
            });
          } else if (wasOpen && !isOpen) {
            pendingInputTransitions.push({
              type: 'cleared',
              sessionId,
              directory: committed.directory,
              pending: null,
            });
          }
        } else {
          for (const transition of walked) pendingInputTransitions.push(transition);
        }
      }
      this.state = { ...this.state, catalog: nextCatalog };
    }
    // A live `null` for a session this store reported `opened`, whose row
    // has since dropped out of the catalog (a listing no longer includes
    // it), changes no row, so the walk above never sees it. Still emit
    // `cleared` so its alert surfaces close. Only the newest accepted
    // `session.input` per session counts.
    const lastInputBySession = new Map<PiSessionId, PiSessionEvent>();
    for (const event of acceptedEvents) {
      if (event.name === 'session.input') lastInputBySession.set(event.sessionId, event);
    }
    for (const [sessionId, event] of lastInputBySession) {
      if ((event.payload as { pending?: unknown }).pending !== null) continue;
      if (nextCatalog.byId.has(sessionId)) continue;
      if (this.pendingInputSequenceById.get(sessionId) !== event.sequence) continue;
      const directory = this.openedPendingInputById.get(sessionId);
      if (directory === undefined) continue;
      pendingInputTransitions.push({ type: 'cleared', sessionId, directory, pending: null });
    }
    const topics: string[] = [];
    // An epoch reset may already have settled carried-over catalog rows.
    if (catalogChanged || epochChangedResidents) topics.push(TOPIC_CATALOG);
    if (acceptedEvents.some((event) => event.name === 'extension.dialog' || event.name === 'extension.dialog.dismiss' || event.name === 'session.snapshot')) {
      topics.push(TOPIC_DIALOGS);
    }
    for (const id of touchedSessionIds) topics.push(`session:${id}`);
    if (topics.length > 0) this.emit(topics);
    this.emitPendingInputTransitions(pendingInputTransitions);
    for (const dismissal of surfaceDismissals) {
      for (const listener of [...this.extensionSurfaceDismissListeners]) {
        try {
          listener(dismissal);
        } catch (error) {
          console.error('[pi-session-store] surface dismiss listener failed', error);
        }
      }
    }
    if (acceptedEvents.some((event) => event.name === 'session.input')) {
      this.requestNeedingSessionMetadataBackfill(
        acceptedEvents
          .filter((event) => event.name === 'session.input')
          .map((event) => event.sessionId),
      );
    }
    if (touched) this.scheduleIdleEviction();
    for (const sessionId of restoreIds) this.restoreTranscript(sessionId);
    if (epochChangedResidents) {
      // Verified epoch change: reconcile every known directory catalog and
      // re-fetch the residents that were hydrated before the reset. Selected
      // session first, bounded concurrency; failed scopes keep a retry
      // obligation.
      this.queueSyncRecovery({ directories: 'all-known', residents: epochChangedResidents });
    }
    for (const [directory, change] of extensionCatalogChanges) {
      if (change.providers) this.requestProviderCatalogRefresh(directory);
      if (change.commands) invalidateCommandCatalogCache(directory);
      if (change.resources) {
        invalidateSkillsLoadCache(directory);
        if (normalizePath(directory) === normalizePath(this.state.directory ?? '')) {
          void useSkillsStore.getState().loadSkills();
        }
      }
    }
  }

  /**
   * Apply accepted events to the catalog row mirror. Lifecycle / snapshot
   * events flip the catalog row's `lifecycle` field; `session.updated` writes
   * title; a remote user-message start stamps last-prompt recency and fills
   * an empty title. Helpers short-circuit on unchanged values. Walks the
   * events in order and chains helpers so a single batch of N events
   * produces at most N narrow row updates.
   *
   * When an event arrives for a session that has not yet been listed by
   * any directory's RPC, `upsertStubRecord` inserts a minimal catalog row
   * (no title, no preview) so the sidebar can render the session as busy
   * instead of painting it idle. The stub is replaced wholesale when the
   * directory's listing finally lands — `applyDirectoryListToCatalog`
   * preserves a non-idle lifecycle on that path so a stub never gets
   * downgraded to idle by a slow list.
   *
   * `session.updated` writes the title without changing last-prompt recency
   * (rename / explicit create). A user-message start from another device
   * both stamps recency and fills an empty stub title from the prompt text
   * so the sidebar does not stay on "Untitled session" until a later list.
   */
  private applyCatalogFromEvents(
    events: readonly PiSessionEvent[],
    working: PiReducerState,
  ): PiSessionCatalogState {
    let catalog = this.state.catalog;
    for (const event of events) {
      // Defensive tombstone filter (commitEvents already filters accepted
      // events): a committed deletion owns the catalog row, so no buffered
      // or late event may stub or touch it again.
      if (this.deletedSessionIds.has(event.sessionId)) continue;
      const reducerSession = working.bySession.get(event.sessionId);
      const reducerLifecycle = reducerSession?.lifecycle;
      const stubLifecycle = lifecycleFromEvent(event);
      if (stubLifecycle !== undefined && !catalog.byId.has(event.sessionId)) {
        catalog = upsertStubRecord(catalog, event.sessionId, event.directory, stubLifecycle);
      }
      // A hydrated session's reducer lifecycle is live state (content events
      // can move it, e.g. retry clearing on first output). A cold session's
      // reducer entry may be a skeleton created by a content delta with a
      // default idle lifecycle; only a lifecycle-bearing event may move its
      // row, so an accurate busy row is not overwritten mid-stream. A retry
      // ends with the first output, which is not such an event: the reducer
      // then turns busy, and the row follows.
      const retryEnded = reducerLifecycle === 'busy' && catalog.byId.get(event.sessionId)?.lifecycle === 'retry';
      if (
        reducerLifecycle !== undefined
        && (this.hydratedSessionIds.has(event.sessionId) || affectsCatalogLifecycle(event) || retryEnded)
      ) {
        catalog = applyLifecycleChange(
          catalog,
          event.sessionId,
          catalogLifecycleFromReducer(reducerLifecycle),
          reducerSession?.retry,
        );
      }
      if (event.name === 'session.input') {
        // Pending-input changes carry no transcript state; the catalog row
        // is their only home. Unknown ids gain a stub row (idle lifecycle)
        // so the session shows up before its directory is listed.
        if (this.acceptPendingInputSequence(event.sessionId, event.sequence)) {
          catalog = applyPendingInputObservation(
            catalog,
            event.sessionId,
            event.directory,
            event.payload.pending,
            event.sequence,
          );
        }
      }
      if (event.name === 'session.snapshot') {
        // A snapshot is the reconnect baseline. Title generation is reported
        // only as events, so a client that missed the end while detached
        // clears the flag here rather than spinning on a stale true; the
        // generated title still arrives on its own `session.updated`.
        catalog = applyTitleGenerating(catalog, event.sessionId, false);
        // Snapshots carry the session's current `inputState`, ordered by the
        // snapshot frame's sequence like every other event observation.
        // Absent means unknown (older daemon) and keeps the current value.
        const snapshotInput = event.payload.snapshot.inputState;
        if (snapshotInput && this.acceptPendingInputSequence(event.sessionId, event.sequence)) {
          catalog = applyPendingInputObservation(
            catalog,
            event.sessionId,
            event.directory,
            snapshotInput.pending,
            event.sequence,
          );
        }
      }
      if (event.name === 'session.updated') {
        const title = typeof event.payload.title === 'string' ? event.payload.title.trim() : '';
        if (title) {
          if (!catalog.byId.has(event.sessionId)) {
            catalog = upsertStubRecord(catalog, event.sessionId, event.directory, stubLifecycle ?? 'idle');
          }
          const existing = catalog.byId.get(event.sessionId);
          catalog = applyTitleChange(
            catalog,
            event.sessionId,
            title,
            existing?.updatedAt ?? Date.now(),
          );
        } else {
          // Empty title: Pi cleared the name. Fall back to the title the
          // list derives from the first user prompt.
          const existing = catalog.byId.get(event.sessionId);
          if (existing) {
            const derived = deriveSessionTitle(existing.preview ?? '');
            catalog = applyTitleChange(catalog, event.sessionId, derived, existing.updatedAt);
          }
        }
      }
      if (event.name === 'session.title') {
        // The daemon is writing this session's title right now, or it has
        // finished. A client that missed the end (its replay window expired
        // mid-generation) is cleared by the next snapshot baseline instead of
        // spinning forever.
        if (event.payload.generating === true || event.payload.generating === false) {
          catalog = applyTitleGenerating(catalog, event.sessionId, event.payload.generating);
        }
      }
      if (event.name === 'assistant.message.start' && event.payload.role === 'user') {
        catalog = touchRecordUpdatedAt(catalog, event.sessionId, Date.now(), {
          directory: event.directory,
          lifecycle: 'busy',
        });
        const existing = catalog.byId.get(event.sessionId);
        const derived = deriveSessionTitle(event.payload.text ?? '');
        if (derived && existing && existing.title.trim().length === 0) {
          catalog = applyTitleChange(catalog, event.sessionId, derived, existing.updatedAt);
        }
      }
    }
    return catalog;
  }

  /** Coalesce an idle-transcript eviction scan onto the next macrotask so a
   *  burst of stream events (or a hot hydrate path) never runs the eviction
   *  scan inside the commit/reducer path. The scan itself is bounded to one
   *  pass per schedule, evicts in LRU order until back under the soft cap,
   *  and only runs when transcripts actually exceed the cap. */
  private scheduleIdleEviction() {
    if (this.evictionScheduled) return;
    if (this.state.reducer.bySession.size <= PI_TRANSCRIPT_EVICTION_SOFT_CAP) return;
    this.evictionScheduled = true;
    queueMicrotask(() => {
      this.evictionScheduled = false;
      this.evictIdleTranscripts();
    });
  }

  private evictIdleTranscripts(): void {
    const bySession = this.state.reducer.bySession;
    if (bySession.size <= PI_TRANSCRIPT_EVICTION_SOFT_CAP) return;
    const protectedIds = new Set<PiSessionId>();
    if (this.state.selectedSessionId) protectedIds.add(this.state.selectedSessionId);
    for (const [sessionId, session] of bySession) {
      if (session.lifecycle === 'busy' || session.lifecycle === 'retry') protectedIds.add(sessionId);
      // A session with an open blocking dialog keeps its transcript so the
      // dialog the badge points at is not dropped; the same holds for a
      // catalog row the daemon reports as needing input (`null` is
      // authoritatively empty and unknown needs nothing — only non-null
      // protects).
      if (session.extensionDialogs.length > 0) protectedIds.add(sessionId);
      // An open custom() surface is live keyboard state the daemon keeps
      // until it closes; dropping it would hide a surface that still waits.
      if (session.extensionSurfaces && session.extensionSurfaces.size > 0) protectedIds.add(sessionId);
      if (this.state.catalog.byId.get(sessionId)?.pendingInput != null) protectedIds.add(sessionId);
    }
    for (const sessionId of this.pendingPromptById) protectedIds.add(sessionId);

    // LRU eviction: drop the longest-idle transcript first, but never
    // evict a protected session. Survivors keep their previous access
    // clock so the next eviction still finds them in the right order.
    const candidates: Array<[PiSessionId, number]> = [];
    for (const sessionId of bySession.keys()) {
      if (protectedIds.has(sessionId)) continue;
      const lastAccess = this.lastAccessById.get(sessionId) ?? 0;
      candidates.push([sessionId, lastAccess]);
    }
    candidates.sort((a, b) => a[1] - b[1]);

    let nextBySession: Map<PiSessionId, PiReducerSessionState> | null = null;
    let nextHydratedIds: Set<PiSessionId> | null = null;
    let nextLastAccess: Map<PiSessionId, number> | null = null;
    let nextCatalog: PiSessionCatalogState | null = null;
    const evictedIds: PiSessionId[] = [];
    let evicted = 0;
    for (const [sessionId] of candidates) {
      if (bySession.size - evicted <= PI_TRANSCRIPT_EVICTION_SOFT_CAP) break;
      if (!nextBySession) nextBySession = new Map(bySession);
      if (!nextHydratedIds) nextHydratedIds = new Set(this.hydratedSessionIds);
      if (!nextLastAccess) nextLastAccess = new Map(this.lastAccessById);
      nextBySession.delete(sessionId);
      nextHydratedIds.delete(sessionId);
      nextLastAccess.delete(sessionId);
      this.activityPhaseById.delete(sessionId);
      // The catalog row stays — only the `hydrated` pointer flips so the
      // sidebar / header can still render metadata for an evicted session.
      nextCatalog = nextCatalog ?? this.state.catalog;
      nextCatalog = applyHydratedChange(nextCatalog, sessionId, false);
      evicted += 1;
      evictedIds.push(sessionId);
    }
    if (!nextBySession || !nextHydratedIds || !nextLastAccess) return;
    this.lastAccessById = nextLastAccess;
    // Compare before the assignment so the catalog gate isn't trivially
    // true after `state.catalog` is rewritten to `nextCatalog`.
    const catalogChanged = !!nextCatalog && nextCatalog !== this.state.catalog;
    this.state = {
      ...this.state,
      reducer: { bySession: nextBySession, lastSequence: new Map(this.state.reducer.lastSequence) },
      hydratedSessionIds: nextHydratedIds,
      ...(nextCatalog ? { catalog: nextCatalog } : {}),
    };
    // Each evicted id's reducer row was dropped, so chat selectors
    // subscribed to that id must re-evaluate (they get `null` now).
    // Chrome also flips via the new `hydratedSessionIds` Set; the catalog
    // emit is gated on `applyHydratedChange` actually changing refs.
    const evictTopics: string[] = [TOPIC_CHROME];
    for (const id of evictedIds) evictTopics.push(`session:${id}`);
    if (catalogChanged) evictTopics.push(TOPIC_CATALOG);
    this.emit(evictTopics);
  }

  private async upsertAndHydrate(detail: Awaited<ReturnType<typeof piClient.getSession>>) {
    const expected = this.runtimeGeneration;
    const nextCatalog = upsertRecord(this.state.catalog, this.recordFromPiSession(detail.session));
    const catalogChanged = nextCatalog !== this.state.catalog;
    this.state = {
      ...this.state,
      sessions: [{ session: detail.session, updatedAt: detail.session.updatedAt }, ...this.state.sessions.filter((item) => item.session.id !== detail.session.id)],
      selectedSessionId: detail.session.id,
      catalog: nextCatalog,
    };
    const topics: string[] = [TOPIC_CHROME];
    if (catalogChanged) topics.push(TOPIC_CATALOG);
    this.emit(topics);
    await this.hydrate(detail.session.id, expected, detail);
  }
  private directory() { if (!this.state.directory) throw new PiRequestError('DAEMON_UNAVAILABLE'); return this.state.directory; }
  private streamCursor(): number | undefined {
    // The main daemon's resume position. Sessions on project daemons are
    // numbered by their own streams and resume through the opaque cursor.
    let max = -1;
    for (const [sessionId, sequence] of this.state.reducer.lastSequence) {
      if (sequence > max && !this.projectStreamBySession.has(sessionId)) max = sequence;
    }
    return max >= 0 ? max : undefined;
  }
  private scope(customDirectory?: string): PiClientScope { return { directory: customDirectory || this.directory(), runtimeKey: getRuntimeKey() }; }
  private reconnectAfterTransportSwitch(): void {
    const sessionId = this.state.selectedSessionId;
    if (!this.stream || !sessionId || !this.state.directory) return;
    void this.reconnect(sessionId, this.runtimeGeneration, getRuntimeKey());
  }
  private resetForRuntime() {
    this.catalogCache.flush();
    this.emitDraftReset();
    this.resetLiveRuntimeState();
    this.state = initialSessionStoreState(this.readCachedCatalog(getRuntimeKey()));
    clearAllRevertNavigations();
    this.navigationGenerationById.clear();
    this.navigationCounter = 0;
    // Broadcast so every subscriber sees the runtime switch before the
    // cluster rebuilds; listener sets stay intact for the new runtime.
    this.emitBroadcast();
  }
  /**
   * Notify listeners registered on any of the supplied topics, plus the
   * broadcast bucket. Each listener is invoked at most once per call.
   * The broadcast fallback keeps `subscribe()`-without-topic tests and
   * legacy callers working without forcing them onto a specific topic.
   */
  private emit(topics: readonly string[]): void {
    if (topics.length === 0) return;
    if (topics.includes(TOPIC_CATALOG)) {
      this.catalogCache.schedule(getRuntimeKey(), this.state.catalog);
    }
    const seen = new Set<Listener>();
    for (const topic of topics) {
      const bucket = this.listenersByTopic.get(topic);
      if (!bucket) continue;
      for (const listener of bucket) {
        if (seen.has(listener)) continue;
        seen.add(listener);
        listener();
      }
    }
    const broadcast = this.listenersByTopic.get(TOPIC_BROADCAST);
    if (!broadcast) return;
    for (const listener of broadcast) {
      if (seen.has(listener)) continue;
      seen.add(listener);
      listener();
    }
  }
  private readCachedCatalog(runtimeKey: string): PiSessionCatalogState {
    try {
      return this.catalogCache.read(runtimeKey) ?? initialCatalog();
    } catch {
      return initialCatalog();
    }
  }
  /** Broadcast the current state to every listener regardless of topic. */
  private emitBroadcast(): void {
    const seen = new Set<Listener>();
    for (const bucket of this.listenersByTopic.values()) {
      for (const listener of bucket) {
        if (seen.has(listener)) continue;
        seen.add(listener);
        listener();
      }
    }
  }
  /** `chrome`-only emit, gated by an `Object.is` field check. */
  private emitChrome(): void {
    // chrome topics never reference-equal on a real change; the explicit
    // call sites guard their own no-ops before invoking this helper.
    this.emit([TOPIC_CHROME]);
  }
}
