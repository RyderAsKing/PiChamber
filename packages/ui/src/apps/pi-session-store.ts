import {
  applyPiEvent,
  dismissExtensionDialog,
  dropExtensionSurface,
  hydrateSessionFromDetail,
  projectSession,
  createReducerPartMap,
  createReducerSession,
  createReducerState,
  type PiProjectedSession,
  type PiReducerSessionState,
  type PiReducerState,
} from '@/lib/pi/event-reducer';
import { mapWithConcurrency } from '@/lib/concurrency';
import { MAIN_STREAM_ID, bootstrapPiSession, projectStreamOf, type PiBootstrapOptions } from '@/lib/pi/bootstrap';
import { recordMobileDiagnostic, recordMobileDiagnosticError } from '@/lib/mobile-error-log';
import { createBrowserUuid } from '@/lib/uuid';
import { getTabClientId } from '@/lib/pi/tab-client-id';
import { PiRequestError, piClient, type PiClientScope } from '@/lib/pi/client';
import { isSessionSwitchingError } from '@/lib/pi/sandboxText';
import { reconnectPiSession } from '@/lib/pi/reconnect';
import { PiStreamCadence } from '@/lib/pi/stream-cadence';
import { invalidateCommandCatalogCache } from '@/lib/pi/commandCatalog';
import { createPiEventStream, setPiSessionStreamEpochResolver, type PiStreamHandle, type PiStreamHandlers } from '@/lib/pi/transport';
import type { PiExtensionSurfaceDismissEvent, PiSessionDetailResponse, PiSessionEvent, PiSessionListItem, PiSessionOpenUrlEvent, PiPendingInputListResponse, PiPendingInputSummary } from '@/lib/pi/protocol';
import type { PiExtensionSurfaceState } from '@/lib/pi/reducers/customSurfaceReducers';
import { isValidPendingInputSummary } from '@/lib/pi/protocol';
import type { PiSession, PiSessionId, PiThinkingLevel } from '@/lib/pi/types';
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
  DIRECTORY_REFRESH_CONCURRENCY,
  pendingInputEqual,
  removeRecord,
  resetCatalogPendingInput,
  upsertRecord,
  upsertStubRecord,
  touchRecordUpdatedAt,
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

export { TOPIC_CATALOG, TOPIC_CHROME, TOPIC_DIALOGS };
export type { PiSessionTopic, PiConnectionState, PiSessionsListStatus, PiSessionStoreState };

let sharedStore: PiSessionStore | null = null;

const LIFECYCLE_EVENT_NAMES = new Set(['session.snapshot', 'session.interrupted', 'session.deleted']);
const affectsCatalogLifecycle = (event: PiSessionEvent): boolean => (
  lifecycleFromEvent(event) !== undefined || LIFECYCLE_EVENT_NAMES.has(event.name)
);

const isRunning = (lifecycle: string | undefined): lifecycle is 'busy' | 'retry' => (
  lifecycle === 'busy' || lifecycle === 'retry'
);

/** Take over the server's clock for a turn that is still running. */
const adoptRunTiming = (
  sessionId: PiSessionId,
  run: { lifecycle?: string; runStartedAt?: number; serverNow?: number },
): void => {
  if (isRunning(run.lifecycle) && typeof run.runStartedAt === 'number') {
    adoptServerRunTiming(sessionId, run.runStartedAt, run.serverNow);
  }
};

/** The daemon lifetime a frame or response is stamped with. */
const stampedEpochOf = (value: unknown): string | undefined => {
  const epoch = (value as { streamEpoch?: unknown } | null | undefined)?.streamEpoch;
  return typeof epoch === 'string' && epoch.length > 0 ? epoch : undefined;
};

/** Keep the newest sequence seen for a session. */
const raiseSequence = (sequences: Map<PiSessionId, number>, sessionId: PiSessionId, sequence: number): void => {
  if ((sequences.get(sessionId) ?? -1) < sequence) sequences.set(sessionId, sequence);
};

const withoutKey = <K, V>(map: ReadonlyMap<K, V>, key: K): ReadonlyMap<K, V> => {
  if (!map.has(key)) return map;
  const next = new Map(map);
  next.delete(key);
  return next;
};

/** A set of listeners where one that throws does not stop the others. */
const createListeners = <T>(name: string) => {
  const listeners = new Set<(value: T) => void>();
  return {
    subscribe: (listener: (value: T) => void): (() => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notify: (value: T): void => {
      for (const listener of [...listeners]) {
        try {
          listener(value);
        } catch (error) {
          console.error(`[pi-session-store] ${name} listener failed`, error);
        }
      }
    },
  };
};

/** Reducer state with one session replaced. */
const withReducerSession = (reducer: PiReducerState, session: PiReducerSessionState): PiReducerState => ({
  ...reducer,
  bySession: new Map(reducer.bySession).set(session.sessionId, session),
});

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
  listener: (event: PiSessionOpenUrlEvent) => void,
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

/** Subscribe to live pending-input transitions on the shared store. */
export const subscribePendingInputTransitions = (
  listener: (transition: PendingInputTransition) => void,
): (() => void) => getPiSessionStore().subscribePendingInputTransitions(listener);

const viteHot = (import.meta as ImportMeta & { hot?: { dispose: (cb: () => void) => void } }).hot;
if (viteHot) {
  viteHot.dispose(() => {
    sharedStore?.dispose();
    sharedStore = null;
  });
}

/** A 4xx (other than a timeout) means the server refused the request. */
const isDefiniteRequestRejection = (error: unknown): boolean => error instanceof PiRequestError
  && typeof error.status === 'number'
  && error.status >= 400
  && error.status < 500
  && error.status !== 408;

/** Reducer state without one session's transcript or sequence marker. */
const withoutReducerSession = (reducer: PiReducerState, sessionId: PiSessionId): PiReducerState => {
  if (!reducer.bySession.has(sessionId) && !reducer.lastSequence.has(sessionId)) return reducer;
  const bySession = new Map(reducer.bySession);
  bySession.delete(sessionId);
  const lastSequence = new Map(reducer.lastSequence);
  lastSequence.delete(sessionId);
  return { ...reducer, bySession, lastSequence };
};

interface HydrateOptions {
  /** Read again although the transcript is resident. */
  force?: boolean;
  /** The answer that created or forked the session: trusted, not read again. */
  known?: PiSessionDetailResponse;
  /** First-attach reads the caller already made; checked like fresh ones. */
  initialHealth?: PiBootstrapOptions['initialHealth'];
  initialDetail?: PiSessionDetailResponse;
}

/** One connected Pi runtime. The store owns a runtime-wide cluster:
 *  a single event stream, a `reducer.bySession` map, `hydratedSessionIds`, and
 *  a `directory` focus pointer for the sidebar/create flow. The cluster lives
 *  until a runtime switch, `clear()`, or `dispose()`. Switching the focused
 *  project is a pointer change; it never disposes the stream or drops
 *  hydrated sessions. Every async completion is generation- and runtime-
 *  guarded so a stale hydrate cannot commit into a new runtime/focus.
 */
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
   *  `select`, successful `commitSession`, accepted events, and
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
  // with the runtime they belong to. A concurrent pass (feeder, retention
  // cleanup) joins the existing listing instead of issuing a duplicate
  // `listSessions`; explicit `refreshDirectoryCatalog` calls are unaffected
  // and still supersede.
  private pendingCatalogPasses = new Map<string, { isRuntimeCurrent: () => boolean; promise: Promise<void> }>();
  /** Committed deletions for the active runtime. A tombstone survives its
   *  echo so an in-flight list, detail, or history response started before
   *  the deletion cannot resurrect the session. Archive and directory moves
   *  keep the session id and never enter this set. Cleared on runtime
   *  switch, clear, and dispose alongside every other runtime-scoped map. */
  private deletedSessionIds = new Set<PiSessionId>();
  private static readonly MAX_DELETED_SESSION_TOMBSTONES = 4_096;
  /** True when the session was authoritatively deleted on this runtime. */
  isDeleted = (sessionId: PiSessionId): boolean => this.deletedSessionIds.has(sessionId);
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
   *  clears the field, and the entry is valid only for its recorded session
   *  id and runtime generation. Only `open()` starts or consumes it; every
   *  other caller keeps its current fetch behavior. Reusing the response
   *  never skips validation: generation, deletion-tombstone, and
   *  stream-epoch checks run at each
   *  consumption point exactly as they would for a fresh request. */
  private transcriptPrefetch: {
    sessionId: PiSessionId;
    generation: number;
    promise: Promise<PiSessionDetailResponse>;
  } | null = null;
  /** Older-message page requests share one in-flight request per session. */
  private historyInflightById = new Map<PiSessionId, Promise<boolean>>();
  /** Per-session navigation generation. Bumped on every `navigate` so a stale
   *  `hydrate` that started before the navigation cannot restore the old tail
   *  after the authoritative truncation. */
  private navigationGenerationById = new Map<PiSessionId, number>();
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
  private noteSessionOwnerChange(sessionId: PiSessionId, unknown: boolean): void {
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
  /** Adopt the stream epoch from a verified source. The displaced epoch is
   *  retired so late frames or responses stamped with it can never downgrade
   *  the baseline. */
  private adoptStreamEpoch(epoch: string): void {
    if (this.streamEpoch === epoch) return;
    if (this.streamEpoch !== null) this.retiredStreamEpochs.add(this.streamEpoch);
    this.streamEpoch = epoch;
  }
  /** True when a stamped response may be committed. A response whose
   *  `streamEpoch` differs from the established epoch — or that was retired
   *  by a verified transition — was generated by a previous daemon process
   *  (stale sequence space) and must be rejected; an unstamped response
   *  cannot be verified and is accepted only until an epoch-capable daemon
   *  establishes the first epoch. */
  private isResponseEpochCurrent(response: unknown, asked?: number): boolean {
    const epoch = stampedEpochOf(response);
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
    if (projectStreamOf(response) !== undefined && !stampedEpochOf(response)) return true;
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
  private setSessionStream(sessionId: PiSessionId, stream: string | undefined, ownerUnknown = false): void {
    if (stream === undefined) this.projectStreamBySession.delete(sessionId);
    else this.projectStreamBySession.set(sessionId, stream);
    this.noteSessionOwnerChange(sessionId, ownerUnknown);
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
    this.setSessionStream(sessionId, stream);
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
    this.setSessionStream(sessionId, stream);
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
      if (isRunning(current?.lifecycle) && !this.pendingPromptById.has(sessionId)) {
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
   * Ordering gate for the `live` lifecycle and `inputState` a listing samples
   * from resident runtimes. Only a list stamped with the established epoch
   * can be ordered against events; an observation is accepted when it is not
   * older than what this client already accepted for that session. `commit`
   * runs after the list is applied: it advances the per-session markers and
   * adopts the server run clock for busy/retry rows the catalog actually
   * holds. List observations never notify, promote activity order, settle a
   * turn clock, or mark a row hydrated.
   */
  private createDirectoryListGates(response: { streamEpoch?: unknown }, streamAttaching: boolean): {
    options: DirectoryListLiveOptions | undefined;
    commit: (items: readonly PiSessionListItem[]) => void;
  } {
    const epoch = stampedEpochOf(response);
    const listStream = projectStreamOf(response);
    // A list-asserted busy row is kept current only by live events. Without
    // an attached stream (for example no folder focused) nothing could ever
    // settle it, so the observation stays unknown. First attach (`open`)
    // passes `streamAttaching` for the stream it attaches right after.
    if (!this.isStreamEpochCurrent(listStream, epoch) || (!this.stream && !streamAttaching)) {
      return { options: undefined, commit: () => undefined };
    }
    const acceptedLive = new Set<PiSessionId>();
    const acceptedSends = new Set<PiSessionId>();
    const acceptedInput = new Map<PiSessionId, number>();
    const isOrdered = (sessionId: PiSessionId, sequence: number, item: PiSessionListItem) => (
      Number.isSafeInteger(sequence) && sequence >= 0 && this.isListRowStreamCurrent(sessionId, listStream, item)
    );
    const options: DirectoryListLiveOptions = {
      acceptLiveObservation: (sessionId, sequence, item) => {
        if (!isOrdered(sessionId, sequence, item)) return false;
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
          if (this.isPromptAccepted(sessionId)) acceptedSends.add(sessionId);
          return false;
        }
        acceptedLive.add(sessionId);
        return true;
      },
      acceptPendingInputObservation: (sessionId, sequence, item) => {
        if (!isOrdered(sessionId, sequence, item)) return false;
        if (sequence < (this.pendingInputSequenceById.get(sessionId) ?? -1)) return false;
        raiseSequence(acceptedInput, sessionId, sequence);
        return true;
      },
    };
    const commit = (items: readonly PiSessionListItem[]) => {
      if (!this.isStreamEpochCurrent(listStream, epoch)) return;
      for (const { session: { id }, live } of items) {
        if (!live) continue;
        if (live.lifecycle === 'idle' && acceptedSends.has(id)) this.reconcileAcceptedPromptFromList(id);
        if (!acceptedLive.has(id)) continue;
        raiseSequence(this.lifecycleSequenceById, id, live.sequence);
        if (this.state.catalog.byId.get(id)?.lifecycle === live.lifecycle) adoptRunTiming(id, live);
      }
      for (const [id, sequence] of acceptedInput) raiseSequence(this.pendingInputSequenceById, id, sequence);
    };
    return { options, commit };
  }
  /** The daemon has taken this session's newest prompt. */
  private isPromptAccepted(sessionId: PiSessionId): boolean {
    const generation = this.promptGenerationById.get(sessionId);
    return generation !== undefined && this.acceptedPromptGenerationById.get(sessionId) === generation;
  }
  /**
   * Apply one directory's list: rows, then the markers its live observations
   * advance, then the listeners. `baseline` is the catalog as the request
   * started; anything that changed since then is newer than the list.
   */
  private commitDirectoryList(
    directory: string,
    response: { streamEpoch?: unknown },
    sessions: PiSessionListItem[],
    baseline: PiSessionCatalogState,
    options: { patch?: Partial<PiSessionStoreState>; topics?: readonly string[]; streamAttaching?: boolean } = {},
  ): void {
    const gates = this.createDirectoryListGates(response, options.streamAttaching === true);
    const catalog = applyDirectoryListWithReconciliation(baseline, this.state.catalog, directory, sessions, Date.now(), this.deletedSessionIds, gates.options);
    const catalogChanged = catalog !== this.state.catalog;
    this.state = { ...this.state, ...options.patch, catalog };
    gates.commit(sessions);
    this.emit([...(options.topics ?? []), ...(catalogChanged ? [TOPIC_CATALOG] : [])]);
    if (catalogChanged) this.raiseOrderingBaselinesForDirectory(directory);
  }
  /**
   * Adopt a health-verified stream epoch. On a change from an established
   * epoch, reset every resident transcript and cursor (the new daemon's
   * sequence space is unrelated) and queue recovery of former residents and
   * all known directories. Optimistic prompts, drafts, and navigation are
   * preserved. Returns the former residents, or null for first contact or no
   * change.
   */
  private applyVerifiedEpochChange(epoch: string): Set<PiSessionId> | null {
    const changed = this.streamEpoch !== null && this.streamEpoch !== epoch;
    this.adoptStreamEpoch(epoch);
    if (!changed) return null;
    const previousResidents = this.resetForEpochChange();
    this.state = {
      ...this.state,
      reducer: createReducerState(),
      hydratedSessionIds: new Set(this.hydratedSessionIds),
    };
    this.queueSyncRecovery({ directories: this.knownDirectories(), residents: previousResidents });
    return previousResidents;
  }
  /** Adopt an epoch from a health answer: reset, recover, and notify when the
   *  daemon restarted. */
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
    // A new epoch means the daemon restarted and may have been upgraded:
    // retry the global pending-input list even after a 404 latched it off.
    this.resetSequenceMarkers();
    this.hydratedSessionIds.clear();
    this.dropInFlightReads();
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
  /** Forget every ordering marker: they number a sequence space that ended. */
  private resetSequenceMarkers(): void {
    this.lifecycleSequenceById.clear();
    this.pendingInputSequenceById.clear();
    this.pendingInputUnsupported = false;
    this.pendingInputFetchInFlight = null;
    this.pendingInputRefetchRequested = false;
    this.pendingMetadataBackfillAttempted.clear();
  }
  /** Stop sharing reads that are still running; their answers are stale. */
  private dropInFlightReads(): void {
    this.restoringTranscriptById.clear();
    this.hydrateInflightById.clear();
    this.historyInflightById.clear();
    this.transcriptPrefetch = null;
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
      if (!isRunning(record.lifecycle)) continue;
      if (this.pendingPromptById.has(record.id)) continue;
      catalog = applyLifecycleChange(catalog, record.id, 'idle');
      removeSessionActivityTiming(record.id);
    }
    if (catalog !== this.state.catalog) this.state = { ...this.state, catalog };
  }
  /** Every directory the catalog knows: a replay miss or epoch change can
   *  hide creates and deletions in any of them. */
  private knownDirectories(): string[] {
    return [...this.state.catalog.listStatusByDirectory.keys()];
  }
  /**
   * Queue reconnect-recovery obligations. Additive and idempotent; starts a
   * bounded recovery pass.
   */
  private queueSyncRecovery(scope: { directories: Iterable<string>; residents: Iterable<PiSessionId> }): void {
    // Every recovery signal (resync snapshot, verified epoch change)
    // re-reads the global pending-input list: it is the cross-directory
    // source the directory re-lists cannot provide. Non-blocking; failure
    // keeps prior state and retries on the next recovery/reconnect trigger.
    this.refreshPendingInputList();
    const directories = [...scope.directories].map(normalizePath).filter((directory): directory is string => Boolean(directory));
    const residents = [...scope.residents].filter(Boolean);
    if (directories.length === 0 && residents.length === 0) return;
    const owed = this.recoveryDirectories.size + this.recoveryResidents.size;
    for (const directory of directories) this.recoveryDirectories.add(directory);
    for (const resident of residents) this.recoveryResidents.add(resident);
    // Even when every scope was already present, a newer resync/epoch signal
    // means an in-flight read must not drain that obligation as if it covered
    // the newer baseline.
    this.recoveryRevision += 1;
    this.recoveryAttempt = 0;
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
    if (this.recoveryDirectories.size + this.recoveryResidents.size > owed) this.publishSyncRecoveryState();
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
    this.emit([TOPIC_CHROME]);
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
    const isOwed = () => this.recoveryDirectories.size > 0 || this.recoveryResidents.size > 0;
    if (!isOwed()) {
      this.publishSyncRecoveryState();
      return;
    }
    this.recoveryRunning = true;
    const isRuntimeCurrent = this.runtimeGuard();
    const expectedEpoch = this.streamEpoch;
    const recoveryRevision = this.recoveryRevision;
    const isSuperseded = () => expectedEpoch !== this.streamEpoch || recoveryRevision !== this.recoveryRevision;
    const passIsCurrent = () => isRuntimeCurrent() && !isSuperseded();
    try {
      await this.recoverResidents(passIsCurrent);
      if (passIsCurrent()) await this.recoverDirectories(passIsCurrent);
    } finally {
      this.recoveryRunning = false;
    }
    if (!isRuntimeCurrent()) return;
    this.publishSyncRecoveryState();
    if (!isOwed()) return;
    if (isSuperseded()) {
      // A newer authoritative signal superseded this pass. Start its pass
      // immediately rather than charging it as a failed retry.
      void this.runSyncRecovery();
      return;
    }
    this.recoveryAttempt += 1;
    if (this.recoveryAttempt > PI_SYNC_RECOVERY_MAX_ATTEMPTS) return;
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      void this.runSyncRecovery();
    }, Math.min(16_000, 1_000 * 2 ** (this.recoveryAttempt - 1)));
  }
  /** Read affected residents again, the selected session first. Live events
   *  and user mutations keep overlaying: `commitSession` preserves newer
   *  resident content and already loaded older history pages. */
  private async recoverResidents(passIsCurrent: () => boolean): Promise<void> {
    const selected = this.state.selectedSessionId;
    const ordered = [...this.recoveryResidents].sort((a, b) => Number(b === selected) - Number(a === selected));
    await mapWithConcurrency(ordered, PI_SYNC_RECOVERY_CONCURRENCY, async (sessionId) => {
      if (!passIsCurrent() || !this.recoveryResidents.has(sessionId)) return;
      const directory = this.resolveSessionDirectory(sessionId) ?? this.state.directory ?? undefined;
      if (directory && !this.isDeleted(sessionId)) {
        try {
          const asked = this.ownershipClock;
          const detail = await piClient.getSession(sessionId, { directory, runtimeKey: getRuntimeKey() });
          if (!passIsCurrent() || detail.session.id !== sessionId) return;
          if (!this.isDeleted(sessionId)) {
            // A stale-epoch response predates the daemon restart; keep the
            // obligation so the next pass re-reads from the current daemon.
            if (!this.isResponseEpochCurrent(detail, asked) || !passIsCurrent()) return;
            const current = this.state.reducer.bySession.get(sessionId);
            if (!current || current.lastSequence <= detail.lastSequence) this.commitSessionDetail(detail);
          }
          this.recoveryResidents.delete(sessionId);
        } catch (error) {
          // A replay miss can hide the deletion event; the detail's 404 is
          // equivalent evidence. Other failures keep the retry obligation.
          if (passIsCurrent() && isInvalidSessionError(error)) this.commitDeletion(sessionId, directory);
        }
      }
      if (this.isDeleted(sessionId)) this.recoveryResidents.delete(sessionId);
      this.publishSyncRecoveryState();
    });
  }
  /** List known directories again, the focused one first. A failed or
   *  superseded listing keeps its obligation. */
  private async recoverDirectories(passIsCurrent: () => boolean): Promise<void> {
    const focused = normalizePath(this.state.directory);
    const ordered = [...this.recoveryDirectories].sort((a, b) => Number(b === focused) - Number(a === focused));
    await mapWithConcurrency(ordered, PI_SYNC_RECOVERY_CONCURRENCY, async (directory) => {
      if (!passIsCurrent() || !this.recoveryDirectories.has(directory)) return;
      const result = await this.refreshDirectoryCatalog(directory);
      if (result.ok && passIsCurrent()) this.recoveryDirectories.delete(directory);
      this.publishSyncRecoveryState();
    });
  }
  /** Whether the runtime this call was made under is still the current one. */
  private runtimeGuard(): () => boolean {
    const generation = this.runtimeGeneration;
    const runtimeKey = getRuntimeKey();
    return () => generation === this.runtimeGeneration && runtimeKey === getRuntimeKey();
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
   * authoritative `INVALID_SESSION`, explicit `session.deleted` event,
   * missed-deletion baseline) funnels through here so catalog, transcript,
   * selection, live activity, and persisted drafts stay consistent. The
   * tombstone is added first so late completions that started before the
   * deletion cannot resurrect the row. When the deleted session was selected,
   * selection falls through to the next active session or clears when none
   * remains.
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
    const recordDirectory = this.resolveSessionDirectory(sessionId, directory)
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
    const deletedRecord = this.state.catalog.byId.get(sessionId);
    const sessions = this.state.sessions.filter((item) => item.session.id !== sessionId);
    const selectedSessionId = this.state.selectedSessionId === sessionId
      ? (sessions.find((item) => !item.session.archived)?.session.id ?? null)
      : this.state.selectedSessionId;
    const nextBySession = new Map(this.state.reducer.bySession);
    nextBySession.delete(sessionId);
    // The deleted session's cursor stays; tombstones and retained cursors
    // share the same memory bound.
    const nextLastSequence = new Map(this.state.reducer.lastSequence);
    if (evictedTombstone) nextLastSequence.delete(evictedTombstone);
    this.hydratedSessionIds.delete(sessionId);
    this.activityPhaseById.delete(sessionId);
    this.pendingPromptById.delete(sessionId);
    this.promptGenerationById.delete(sessionId);
    this.acceptedPromptGenerationById.delete(sessionId);
    this.lastAccessById.delete(sessionId);
    const catalog = removeRecord(this.state.catalog, sessionId);
    const sessionLoadErrorById = withoutKey(this.state.sessionLoadErrorById, sessionId);
    if (
      !hadResident
      && wasDeleted
      && selectedSessionId === this.state.selectedSessionId
      && sessionLoadErrorById === this.state.sessionLoadErrorById
    ) return false;
    this.commit({
      sessions,
      selectedSessionId,
      hydratedSessionIds: new Set(this.hydratedSessionIds),
      reducer: { bySession: nextBySession, lastSequence: nextLastSequence },
      catalog,
      sessionLoadErrorById,
    }, [`session:${sessionId}`, TOPIC_CHROME]);
    if (deletedRecord?.pendingInput != null) {
      this.emitPendingInputTransitions([{
        type: 'cleared',
        sessionId,
        directory: deletedRecord.directory,
        pending: null,
      }]);
    }
    return true;
  }
  /**
   * Authoritative `INVALID_SESSION` cleanup: the shared deletion commit, then
   * the buffered live events (the tombstone is in place, so events for the
   * missing id are skipped while unrelated sessions survive in order), then
   * the transcript of whichever session the selection fell through to.
   */
  private handleInvalidSession(sessionId: PiSessionId, directory: string, expected: number, buffered: readonly PiSessionEvent[]): void {
    const wasSelected = this.state.selectedSessionId === sessionId;
    this.commitDeletion(sessionId, directory);
    this.commitEvents(buffered);
    if (expected !== this.runtimeGeneration || !wasSelected) return;
    const nextSelectedSessionId = this.state.selectedSessionId;
    const focusPending = nextSelectedSessionId !== null && !this.hydratedSessionIds.has(nextSelectedSessionId);
    if (focusPending !== this.state.focusPending) this.commit({ focusPending });
    if (focusPending) void this.hydrate(nextSelectedSessionId, expected);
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
  /** True once the runtime-wide cluster is attached and healthy: folder
   *  changes from here on route through `focusProject`, which never
   *  re-bootstraps, disposes the stream, or bumps `runtimeGeneration`. */
  private isClusterUsable(): boolean {
    return this.state.connection !== 'error' && (this.stream !== null || this.state.connection === 'ready');
  }

  getState = () => this.state;
  /**
   * Subscribe to store commits. Production hooks must pass an explicit
   * topic so a token delta in one session does not wake every chat
   * transcript selector; tests and legacy callers may omit the topic to
   * receive every commit (broadcast).
   */
  subscribe = (listener: Listener, topic: string = TOPIC_BROADCAST): (() => void) => {
    const set = this.listenersByTopic.get(topic) ?? new Set();
    this.listenersByTopic.set(topic, set);
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  };
  private extensionSurfaceDismissals = createListeners<ExtensionSurfaceDismissal>('surface dismiss');
  /** Hears surfaces this tab held end (UI side effects such as toasts). */
  subscribeExtensionSurfaceDismissals = this.extensionSurfaceDismissals.subscribe;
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
  private pendingInputTransitions = createListeners<PendingInputTransition>('pending-input');
  subscribePendingInputTransitions = this.pendingInputTransitions.subscribe;
  private draftEvents = createListeners<PiSessionEvent>('draft');
  private draftResets = createListeners<void>('draft');
  subscribeDraftEvents = (listener: DraftEventListener): (() => void) => {
    const unsubscribeEvents = this.draftEvents.subscribe((event) => listener.onEvent(event));
    const unsubscribeResets = this.draftResets.subscribe(() => listener.onReset());
    return () => {
      unsubscribeEvents();
      unsubscribeResets();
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
    this.draftEvents.notify(event);
  }
  private emitDraftReset(): void {
    this.draftSequence = -1;
    this.draftResets.notify();
  }
  private openRequests = createListeners<PiSessionOpenUrlEvent>('open-request');
  subscribeOpenRequests = this.openRequests.subscribe;
  private emitPendingInputTransitions(transitions: readonly PendingInputTransition[]): void {
    for (const transition of transitions) {
      if (transition.type === 'opened') this.openedPendingInputById.set(transition.sessionId, transition.directory);
      else this.openedPendingInputById.delete(transition.sessionId);
    }
    for (const transition of transitions) this.pendingInputTransitions.notify(transition);
  }
  /** Take the stream down and forget what was tracked for its sessions. */
  private resetCluster(): void {
    this.providerRefreshRevisionByDirectory.clear();
    this.hydratedSessionIds.clear();
    this.activityPhaseById.clear();
    this.pendingPromptById.clear();
    this.promptGenerationById.clear();
    this.acceptedPromptGenerationById.clear();
    this.lastAccessById.clear();
    this.lastAccessClock = 0;
    this.lastSelectedByDirectory.clear();
    this.directoryRefreshGenerationByDirectory.clear();
    this.evictionScheduled = false;
    this.dropInFlightReads();
    this.cadence.dispose();
    this.stream?.dispose();
    this.stream = null;
  }
  /** Forget everything that belongs to the outgoing runtime. */
  private resetLiveRuntimeState(): void {
    this.resetCluster();
    this.deletedSessionIds.clear();
    this.runtimeGeneration += 1;
    this.focusGeneration += 1;
    this.pendingPreferredSessionId = null;
    this.userSelection = null;
    for (const timer of this.remoteSendRefreshTimers.values()) clearTimeout(timer);
    this.remoteSendRefreshTimers.clear();
    this.sendUnarchiveTokenById.clear();
    this.streamEpoch = null;
    this.retiredStreamEpochs.clear();
    this.projectStreamEpochs.clear();
    this.projectStreamBySession.clear();
    this.sessionOwnerChangedAt.clear();
    this.sessionOwnerUnknown.clear();
    this.projectEventCursor = undefined;
    this.resetSequenceMarkers();
    this.openedPendingInputById.clear();
    this.clearSyncRecovery();
    this.streamGeneration += 1;
    this.streamReadyRevision += 1;
    clearAllRevertNavigations();
    this.navigationGenerationById.clear();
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

  private recordClusterConnectionChange(nextConnection: PiConnectionState, error?: PiRequestError): void {
    if (this.state.connection !== nextConnection) {
      recordMobileDiagnostic('pi-connection', {
        code: nextConnection,
        detail: error?.code,
      });
    }
  }

  dispose = () => {
    this.catalogCache.flush();
    this.resetLiveRuntimeState();
    this.unsubscribeRuntime();
    this.uninstallSessionStreamEpochResolver();
    // Broadcast the reset so any mounted consumer sees the empty state
    // before the listener sets are torn down.
    const initial = initialSessionStoreState();
    this.recordClusterConnectionChange(initial.connection);
    this.state = initial;
    this.emitBroadcast();
    this.listenersByTopic.clear();
  };
  reportError = (error: unknown) => {
    const reported = asError(error);
    this.recordClusterConnectionChange('error', reported);
    this.commit({ error: reported, connection: 'error' });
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
    const isRuntimeCurrent = this.runtimeGuard();
    const streamGeneration = ++this.streamGeneration;
    const fromSequence = this.streamCursor();
    let recoveryStream: PiStreamHandle | null = null;
    let restartTimer: ReturnType<typeof setTimeout> | undefined;
    const isCurrentRecovery = () => isRuntimeCurrent()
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
      runtimeKey: getRuntimeKey(),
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
    this.commit({
      sessionLoadErrorById: new Map(this.state.sessionLoadErrorById).set(sessionId, error),
      focusPending: this.state.selectedSessionId === sessionId ? false : this.state.focusPending,
    });
  }
  private clearSessionLoadError(sessionId: string) {
    const sessionLoadErrorById = withoutKey(this.state.sessionLoadErrorById, sessionId);
    if (sessionLoadErrorById !== this.state.sessionLoadErrorById) this.commit({ sessionLoadErrorById });
  }
  clear = () => {
    this.resetLiveRuntimeState();
    this.recordClusterConnectionChange('ready');
    this.state = { ...initialSessionStoreState(), connection: 'ready' };
    // Broadcast the empty state so mounted UI hears the reset; listener
    // sets stay intact so the cluster can be rebuilt without resubscribing.
    this.emitBroadcast();
  };

  // Catalog refresh — per-directory listings populate `state.catalog` with
  // metadata for every known session. Failures preserve prior rows and flip
  // the directory's `listStatusByDirectory` entry to `'failed'`; other
  // directories are untouched.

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
    this.commit({ catalog: nextCatalog }, []);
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
    const isRuntimeCurrent = this.runtimeGuard();
    const task = piClient.listPendingInput({ runtimeKey: getRuntimeKey() }).then(
      (response) => {
        if (isRuntimeCurrent()) this.applyPendingInputList(response);
      },
      (error) => {
        if (isRuntimeCurrent() && error instanceof PiRequestError && error.status === 404) {
          this.pendingInputUnsupported = true;
        }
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
    const isRuntimeCurrent = this.runtimeGuard();
    const isSuperseded = () => (
      this.directoryRefreshGenerationByDirectory.get(normalized) !== generation || !isRuntimeCurrent()
    );
    // Baseline snapshot for mutation reconciliation: every catalog mutation
    // that commits after this line (rename/archive/remove/create/detail
    // upserts/stream-event metadata) is newer than the listing and must
    // survive it per session. Held in this operation's closure, so its
    // lifetime is exactly the RPC duration.
    const baseline = this.state.catalog;
    this.commit({ catalog: markDirectoryLoading(this.state.catalog, normalized) }, []);
    try {
      const result = await piClient.listSessions({ directory: normalized, runtimeKey });
      if (isSuperseded()) return { ok: true };
      this.assertListCurrent(result);
      this.commitDirectoryList(normalized, result, this.filterDeletedListItems(result.sessions), baseline);
      return { ok: true };
    } catch (error) {
      if (isSuperseded()) return { ok: true };
      const requestError = asError(error);
      const isFocused = normalizePath(this.state.directory) === normalized;
      this.commit(
        { catalog: markDirectoryFailed(this.state.catalog, normalized), ...(isFocused ? { error: requestError } : {}) },
        isFocused ? [TOPIC_CHROME] : [],
      );
      return { ok: false, error: requestError };
    }
  }

  /**
   * Refresh the catalog for many directories concurrently. Schedules at
   * most two listings in flight at any moment. Each directory's success/failure
   * is independent; a failed directory does not affect the others.
   */
  async refreshAllDirectoryCatalogs(directories: Iterable<string>): Promise<void> {
    const isRuntimeCurrent = this.runtimeGuard();
    const passes: Promise<void>[] = [];
    const owned: Array<{ directory: string; finish: () => void }> = [];
    for (const directory of new Set([...directories].map(normalizePath))) {
      if (!directory) continue;
      const pending = this.pendingCatalogPasses.get(directory);
      if (pending?.isRuntimeCurrent()) {
        passes.push(pending.promise);
        continue;
      }
      let finish: () => void = () => undefined;
      const promise = new Promise<void>((resolve) => {
        finish = () => {
          if (this.pendingCatalogPasses.get(directory)?.promise === promise) this.pendingCatalogPasses.delete(directory);
          resolve();
        };
      });
      this.pendingCatalogPasses.set(directory, { isRuntimeCurrent, promise });
      owned.push({ directory, finish });
      passes.push(promise);
    }
    try {
      await mapWithConcurrency(owned, DIRECTORY_REFRESH_CONCURRENCY, async ({ directory, finish }) => {
        await this.refreshDirectoryCatalog(directory).finally(finish);
      });
      await Promise.all(passes);
    } finally {
      // A pass that ends early must not strand joiners on directories it
      // never started.
      for (const { finish } of owned) finish();
    }
  }

  async start(options: {
    directory?: string | null;
    sessionId?: PiSessionId | null;
    /** Whether `directory` is authoritative for this session. Set false for
     *  persisted startup hints that must be revalidated against the runtime. */
    sessionDirectoryKnown?: boolean;
  } = {}): Promise<void> {
    if (this.isClusterUsable()) {
      await this.focusProject(options.directory ?? null, options.sessionId ?? null);
      return;
    }
    try {
      const requestedDirectory = options.directory?.trim() ? options.directory : null;
      // A caller-provided authoritative cwd is enough to attach. `open` lists
      // that folder, hydrates the id once, and only then `getSession`s if the
      // id lives elsewhere. Persisted startup directories are different: the
      // connected host may have moved or may use another filesystem, so find
      // the session without scoping the lookup to that stale hint.
      const isDirectoryGuess = Boolean(options.sessionId) && options.sessionDirectoryKnown === false;
      if (requestedDirectory && !isDirectoryGuess) {
        await this.open(requestedDirectory, options.sessionId);
        return;
      }
      if (options.sessionId) {
        const detail = await piClient.getSession(options.sessionId, { runtimeKey: getRuntimeKey() }).catch(() => null);
        if (detail?.session?.directory) {
          await this.open(detail.session.directory, options.sessionId, detail);
          return;
        }
      }
      // An unverified persisted session id is not carried into another folder.
      const fallbackSessionId = isDirectoryGuess ? undefined : options.sessionId;
      if (requestedDirectory) {
        await this.open(requestedDirectory, fallbackSessionId);
        return;
      }
      const { projects } = await piClient.listProjects({ runtimeKey: getRuntimeKey() });
      const directory = (projects.find((project) => project.selected) ?? projects[0])?.directory;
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
    if (this.isClusterUsable()) {
      await this.focusProject(null, null);
      return;
    }
    const expected = ++this.runtimeGeneration;
    this.focusGeneration = expected;
    this.pendingPreferredSessionId = null;
    this.transcriptPrefetch = null;
    this.recordClusterConnectionChange('loading');
    const noProject = {
      directory: null,
      sessions: [],
      selectedSessionId: null,
      sessionsListStatus: 'idle',
      focusPending: false,
      error: null,
    } as const;
    this.commit({ ...noProject, connection: 'loading' });
    try {
      const health = await this.checkHealth({ runtimeKey: getRuntimeKey() }, expected);
      if (!health) return;
      this.recordClusterConnectionChange('ready');
      this.state = { ...this.state, ...noProject, connection: 'ready' };
      this.attachClusterStream();
      this.emit([TOPIC_CHROME, TOPIC_CATALOG]);
      // The epoch is established; pull the global pending-input list once
      // for bootstrap. Non-blocking and never authoritative-empty.
      this.refreshPendingInputList();
    } catch (error) {
      if (expected === this.runtimeGeneration) this.reportError(error);
    }
  }
  /**
   * Ask the runtime whether it is ready and adopt its stream lifetime, which
   * is a verified epoch change when the daemon restarted since. Null when a
   * newer attach took over meanwhile; rejects when the runtime is not ready.
   */
  private async checkHealth(scope: PiClientScope, expected: number) {
    const health = await piClient.health(scope);
    if (expected !== this.runtimeGeneration) return null;
    if (health.state !== 'ready') {
      throw new PiRequestError(health.error?.code ?? 'DAEMON_UNAVAILABLE', health.error?.message);
    }
    if (health.streamEpoch) this.handleVerifiedEpochChange(health.streamEpoch);
    return health;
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
  private attachClusterStream(): void {
    if (this.stream) return;
    const fromSequence = this.streamEpoch ? this.streamCursor() : undefined;
    this.stream = createPiEventStream(this.ownedStreamHandlers(++this.streamGeneration, (event) => this.apply(event)), {
      ...(this.streamEpoch ? { streamEpoch: this.streamEpoch } : {}),
      ...(fromSequence !== undefined ? { fromSequence } : {}),
      ...(this.projectEventCursor ? { cursor: this.projectEventCursor } : {}),
      runtimeKey: getRuntimeKey(),
    });
  }
  /** Handlers for the cluster's stream: callbacks from a stream that was
   *  replaced, or from another runtime, do nothing. */
  private ownedStreamHandlers(streamGeneration: number, onEvent: (event: PiSessionEvent) => void): PiStreamHandlers {
    const isRuntimeCurrent = this.runtimeGuard();
    const whenCurrent = <T extends unknown[]>(handler: (...args: T) => void) => (...args: T) => {
      if (isRuntimeCurrent() && streamGeneration === this.streamGeneration) handler(...args);
    };
    return {
      onEvent: whenCurrent(onEvent),
      onReconnect: whenCurrent(() => this.markStreamReconnected()),
      onEpochChange: whenCurrent((epoch: string) => this.handleVerifiedEpochChange(epoch)),
      onAuthRequired: whenCurrent(() => this.handleStreamAuthRequired()),
    };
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
      this.commit({ directory: null, sessions: [], sessionsListStatus: 'idle', focusPending: false, error: null });
      return;
    }
    // Warm path: the preferred session is already hydrated. Select it
    // immediately and let the list resolve in the background so the chat
    // skips the loader on a known-good folder switch. The cluster pointer
    // and `sessionsListStatus` still update so the sidebar catches up.
    const expected = ++this.focusGeneration;
    const selectionAtStart = this.selectionRevision;
    this.pendingPreferredSessionId = desiredSessionId;
    // Folder focus never consumes the first-attach prefetch.
    this.transcriptPrefetch = null;
    const isWarm = desiredSessionId !== null && this.hydratedSessionIds.has(desiredSessionId);
    this.commit({
      directory: nextDirectory,
      sessions: [],
      selectedSessionId: desiredSessionId,
      sessionsListStatus: 'loading',
      focusPending: !isWarm,
      error: null,
    });
    if (isWarm) this.touchLastAccess(desiredSessionId);
    await this.resolveFocus(expected, nextDirectory, selectionAtStart);
  }

  /** List the focused folder and select its session. A failure is recorded
   *  as `sessionsListStatus: 'failed'`, never as an empty success, and the
   *  cluster `connection` is not flipped. */
  private async resolveFocus(expected: number, requestedDirectory: string, selectionAtStart: number): Promise<void> {
    const runtimeKey = getRuntimeKey();
    const startedRuntimeGeneration = this.runtimeGeneration;
    const isCurrent = () => expected === this.focusGeneration && startedRuntimeGeneration === this.runtimeGeneration;
    const baseline = this.state.catalog;
    try {
      const selected = await this.retryFocusRequest(() => piClient.selectProject(requestedDirectory, { runtimeKey }), isCurrent);
      if (!selected || !isCurrent()) return;
      const directory = selected.directory;
      if (normalizePath(directory) !== normalizePath(this.state.directory)) this.commit({ directory });
      const list = await this.retryFocusRequest(async () => {
        const answer = await piClient.listSessions({ directory, runtimeKey });
        if (isCurrent()) this.assertListCurrent(answer);
        return answer;
      }, isCurrent);
      if (!list || !isCurrent()) return;
      const choice = await this.chooseListedSession({
        directory,
        listed: this.filterDeletedListItems(list.sessions),
        desiredSessionId: this.newerSelection(selectionAtStart, directory) ?? this.pendingPreferredSessionId,
        selectionAtStart,
        isCurrent,
        read: (sessionId) => piClient.getSession(sessionId, { directory, runtimeKey }),
        openElsewhere: (detail) => this.focusProject(detail.session.directory, detail.session.id),
      });
      if (!choice) return;
      const { selectedSessionId, sessions } = choice;
      const needsTranscript = selectedSessionId !== null && !this.hydratedSessionIds.has(selectedSessionId);
      this.commitDirectoryList(directory, list, sessions, baseline, {
        patch: { sessions, selectedSessionId, sessionsListStatus: 'ready', focusPending: needsTranscript, error: null },
        topics: [TOPIC_CHROME],
      });
      if (selectedSessionId) this.touchLastAccess(selectedSessionId);
      if (needsTranscript) await this.hydrate(selectedSessionId, this.runtimeGeneration);
    } catch (error) {
      if (isCurrent()) {
        this.commit({ sessions: [], sessionsListStatus: 'failed', focusPending: false, error: asError(error) });
      }
    }
  }

  /**
   * Pick the session a freshly listed folder shows: a selection made while
   * the list was loading, else the wanted session, else the first active one.
   * A wanted session the list does not hold is read by id first; one that
   * turns out to live in another folder is opened there instead. Null when
   * the caller has nothing left to do.
   */
  private async chooseListedSession(options: {
    directory: string;
    listed: PiSessionListItem[];
    desiredSessionId: PiSessionId | null;
    selectionAtStart: number;
    isCurrent: () => boolean;
    read: (sessionId: PiSessionId) => Promise<PiSessionDetailResponse>;
    openElsewhere: (detail: PiSessionDetailResponse) => Promise<void>;
  }): Promise<{ sessions: PiSessionListItem[]; selectedSessionId: PiSessionId | null; detail?: PiSessionDetailResponse } | null> {
    const { directory, desiredSessionId, selectionAtStart, isCurrent } = options;
    let sessions = options.listed;
    let detail: PiSessionDetailResponse | undefined;
    if (desiredSessionId && !this.isDeleted(desiredSessionId) && !sessions.some((item) => item.session.id === desiredSessionId)) {
      try {
        const read = await options.read(desiredSessionId);
        if (!isCurrent()) return null;
        if (read.session.directory && normalizePath(read.session.directory) !== normalizePath(directory)) {
          if (!this.newerSelection(selectionAtStart, directory)) {
            await options.openElsewhere(read);
            return null;
          }
        } else {
          sessions = [{ session: read.session, updatedAt: read.session.updatedAt }, ...sessions];
          detail = read;
        }
      } catch (error) {
        if (!isCurrent()) return null;
        // Any other failure keeps the wanted id selected, so its hydrate
        // records a load error for the chat to show.
        if (isInvalidSessionError(error)) this.commitDeletion(desiredSessionId, directory);
      }
    }
    this.pendingPreferredSessionId = null;
    const isSelectable = (sessionId: PiSessionId | null) => sessionId !== null && !this.isDeleted(sessionId);
    const selectedSessionId = [this.newerSelection(selectionAtStart, directory), desiredSessionId].find(isSelectable)
      ?? sessions.find((item) => !item.session.archived)?.session.id
      ?? null;
    return { sessions, selectedSessionId, ...(detail && selectedSessionId === desiredSessionId ? { detail } : {}) };
  }

  /** Reject a session list that a previous daemon lifetime answered. */
  private assertListCurrent(response: unknown): void {
    if (!this.isListResponseCurrent(response)) {
      throw new PiRequestError('DAEMON_REQUEST_FAILED', 'Session list predates the current stream epoch');
    }
  }

  /** Classify which errors are transient enough to retry once before we
   *  commit a `failed` focus state. Server 5xx and explicit daemon
   *  unavailability qualify; a 4xx (except 408/429) or a malformed
   *  response should not be retried because it is not going to disappear
   *  on its own. */
  private shouldRetryFocusError(error: unknown): boolean {
    if (!(error instanceof PiRequestError) || error.code === 'DAEMON_UNAVAILABLE') return true;
    const status = error.status ?? 0;
    return (status >= 500 && status < 600) || status === 408 || status === 429;
  }

  /** Make a focus request, once more after a short wait when it failed for a
   *  passing reason. Undefined when the focus moved on while waiting. */
  private async retryFocusRequest<T>(request: () => Promise<T>, isCurrent: () => boolean): Promise<T | undefined> {
    try {
      return await request();
    } catch (error) {
      if (!this.shouldRetryFocusError(error)) throw error;
      await delayBeforeRetry();
      return isCurrent() ? request() : undefined;
    }
  }

  /** Start the first-attach transcript prefetch for a known preferred
   *  session id. The request runs while `selectProject` → health →
   *  `listSessions` resolve; later `open()` steps reuse the in-flight
   *  response instead of issuing a second `getSession`. A sidecar no-op
   *  catch keeps an unconsumed rejection from surfacing as an unhandled
   *  promise rejection; consumers still observe the original outcome. */
  private startTranscriptPrefetch(sessionId: PiSessionId, directory: string, preferredDetail?: PiSessionDetailResponse): void {
    if (this.isDeleted(sessionId)) return;
    const runtimeKey = getRuntimeKey();
    const promise = preferredDetail?.session.id === sessionId
      ? Promise.resolve(preferredDetail)
      : piClient.getSession(sessionId, { directory, runtimeKey });
    void promise.catch(() => undefined);
    this.transcriptPrefetch = { sessionId, generation: this.runtimeGeneration, promise };
  }
  /** Take the prefetch for single-use consumption: a second consumer always
   *  falls back to a fresh request. Rejection propagates to the taker, which
   *  handles it exactly as if its own request had failed there. */
  private takeTranscriptPrefetch(sessionId: PiSessionId): Promise<PiSessionDetailResponse> | null {
    const current = this.transcriptPrefetch;
    this.transcriptPrefetch = null;
    return current?.generation === this.runtimeGeneration && current.sessionId === sessionId ? current.promise : null;
  }

  /** `preferredDetail` is the read that told the caller which folder the
   *  preferred session is in; it is used in place of the prefetch, and
   *  validated against the stream epoch like one. */
  async open(
    directory: string,
    preferredSessionId?: PiSessionId | null,
    preferredDetail?: PiSessionDetailResponse,
  ): Promise<void> {
    // Once the cluster covers the connected runtime, a directory change is a
    // focus change. A full build is for the first project of a runtime and
    // for recovering from a failed connection.
    if (this.isClusterUsable()) {
      await this.focusProject(directory, preferredSessionId);
      return;
    }
    if (directory === this.state.directory && this.state.connection === 'loading') {
      if (preferredSessionId && preferredSessionId !== this.state.selectedSessionId) {
        this.pendingPreferredSessionId = preferredSessionId;
        this.commit({ selectedSessionId: preferredSessionId, error: null });
      }
      return;
    }
    const expected = ++this.runtimeGeneration;
    this.focusGeneration = expected;
    // A first attach with no explicit preference must not clear a selection
    // made before the provider mounted. A directory change cannot inherit it.
    const earlySelection = !preferredSessionId && this.userSelection
      && (!this.userSelection.directory || normalizePath(this.userSelection.directory) === normalizePath(directory))
      ? this.userSelection.id : null;
    this.pendingPreferredSessionId = preferredSessionId ?? earlySelection;
    const selectionAtStart = this.selectionRevision;
    // This is a same-runtime cluster rebuild, not a runtime switch. Keep
    // deletion tombstones so late reads from the displaced cluster cannot
    // resurrect sessions that were already authoritatively removed.
    this.resetCluster();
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
    this.emit([TOPIC_CHROME]);
    const runtimeKey = getRuntimeKey();
    const baseline = this.state.catalog;
    // The transcript fetch does not depend on project selection, health,
    // or the list when the preferred session id is already known: start
    // it now so it flies while the serial bootstrap below resolves.
    if (this.pendingPreferredSessionId) {
      this.startTranscriptPrefetch(this.pendingPreferredSessionId, directory, preferredDetail);
    }
    const isCurrent = () => expected === this.runtimeGeneration;
    try {
      const selected = await piClient.selectProject(directory, { runtimeKey });
      if (!isCurrent()) return;
      if (selected.directory !== directory) this.commit({ directory: selected.directory });
      const scope: PiClientScope = { directory: selected.directory, runtimeKey };
      const initialHealth = await this.checkHealth(scope, expected);
      if (!initialHealth) return;
      const list = await piClient.listSessions(scope);
      if (!isCurrent()) return;
      this.assertListCurrent(list);
      const choice = await this.chooseListedSession({
        directory: selected.directory,
        listed: this.filterDeletedListItems(list.sessions),
        desiredSessionId: this.newerSelection(selectionAtStart, selected.directory) ?? this.pendingPreferredSessionId,
        selectionAtStart,
        isCurrent,
        read: (sessionId) => this.takeTranscriptPrefetch(sessionId) ?? piClient.getSession(sessionId, scope),
        openElsewhere: (detail) => this.open(detail.session.directory, detail.session.id, detail),
      });
      if (!choice) return;
      const { sessions, selectedSessionId } = choice;
      // First-attach: the cluster owns this runtime the moment its list
      // resolves. A folder click during list → hydrate → stream-attach
      // must focus, not dispose, so `connection` flips to `'ready'` here,
      // before SSE is plugged.
      this.recordClusterConnectionChange('ready');
      this.commitDirectoryList(selected.directory, list, sessions, baseline, {
        patch: { sessions, selectedSessionId, connection: 'ready' },
        topics: [TOPIC_CHROME],
        streamAttaching: true,
      });
      // The epoch is established; pull the global pending-input list once
      // for bootstrap. Non-blocking and never authoritative-empty.
      this.refreshPendingInputList();
      if (selectedSessionId) {
        // A prefetch that failed is not reported here: hydrate reads again.
        const initialDetail = choice.detail
          ?? await this.takeTranscriptPrefetch(selectedSessionId)?.catch(() => undefined);
        await this.hydrate(selectedSessionId, expected, { initialHealth, initialDetail });
      }
      if (isCurrent() && this.state.connection === 'ready') this.recoveryRestarts = 0;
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
      ?? this.listedSession(sessionId)?.directory;
    this.userSelection = { id: sessionId, directory: sessionDir ?? this.state.directory, revision: ++this.selectionRevision };
    if (sessionDir && normalizePath(sessionDir) !== normalizePath(this.state.directory)) {
      // Stay inside the live cluster while it has its stream.
      if (this.stream) await this.focusProject(sessionDir, sessionId);
      else await this.open(sessionDir, sessionId);
      return;
    }
    if (this.state.connection === 'loading') {
      if (this.state.selectedSessionId === sessionId) return;
      this.pendingPreferredSessionId = sessionId;
      this.commit({ selectedSessionId: sessionId, error: null });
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
    this.commit({ selectedSessionId: sessionId, error: null, focusPending: false });
    this.touchLastAccess(sessionId);
    const resident = this.state.reducer.bySession.get(sessionId);
    // A transcript read from disk while its sandbox could not start is read
    // again on every visit: the sandbox may work by now.
    if (this.stream && this.hydratedSessionIds.has(sessionId) && resident && !resident.readOnly) {
      this.scheduleIdleEviction();
      return;
    }
    await this.hydrate(sessionId, this.runtimeGeneration, { force: resident?.readOnly !== undefined });
  }

  /** Read a session's detail again, whatever is resident. Used for a
   *  transcript shown read-only because its sandbox could not start: the
   *  answer is live once the sandbox works, and read-only again (or a load
   *  error) while it does not. */
  async reloadSession(sessionId: PiSessionId): Promise<void> {
    if (!sessionId) return;
    await this.hydrate(sessionId, this.runtimeGeneration, { force: true });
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
    await this.adoptSession(detail, options?.select !== false);
    return detail.session.id;
  }
  /** Show a session this client just made: its catalog row first, so sidebar
   *  and header have it without waiting for the event, then its transcript. */
  private async adoptSession(detail: PiSessionDetailResponse, select: boolean): Promise<void> {
    const { session } = detail;
    this.commit({
      sessions: [{ session, updatedAt: session.updatedAt }, ...this.state.sessions.filter((item) => item.session.id !== session.id)],
      selectedSessionId: select ? session.id : this.state.selectedSessionId,
      catalog: upsertRecord(this.state.catalog, createRecordFromPiSession(session, this.state.catalog)),
    });
    await this.hydrate(session.id, this.runtimeGeneration, { known: detail });
  }

  async rename(sessionId: string, title: string) {
    const isRuntimeCurrent = this.runtimeGuard();
    await piClient.renameSession({ sessionId, title }, this.scope());
    // A runtime switch while the RPC was in flight must not mutate the new
    // runtime's catalog with the old runtime's confirmation.
    if (!isRuntimeCurrent()) return;
    this.commit({
      sessions: this.listWith(sessionId, { title }),
      catalog: applyTitleChange(this.state.catalog, sessionId, title, Date.now()),
    });
  }
  private listedSession(sessionId: PiSessionId): PiSession | undefined {
    return this.state.sessions.find((item) => item.session.id === sessionId)?.session;
  }
  private listWith(sessionId: PiSessionId, change: Partial<PiSession>): PiSessionListItem[] {
    return this.state.sessions.map((item) => (
      item.session.id === sessionId ? { ...item, session: { ...item.session, ...change } } : item
    ));
  }
  private resolveSessionDirectory(sessionId: string, explicitDirectory?: string): string | undefined {
    return explicitDirectory
      ?? this.state.catalog.byId.get(sessionId)?.directory
      ?? this.listedSession(sessionId)?.directory;
  }
  /**
   * Archive and unarchive are optimistic: the row changes before the server
   * answers, so it leaves (or rejoins) the sidebar at once. A failed write
   * puts the previous value back, unless a newer archive change for the same
   * session replaced it, and rethrows for the caller to report.
   */
  async archive(sessionId: string, archived: boolean, directory?: string) {
    const isRuntimeCurrent = this.runtimeGuard();
    const sessionDir = this.resolveSessionDirectory(sessionId, directory);
    const row = this.state.catalog.byId.get(sessionId);
    const previousArchived = row?.archived ?? this.listedSession(sessionId)?.archived;
    const previousArchivedAt = row?.archivedAt;
    const revision = ++this.archiveRevision;
    this.archiveRevisionById.set(sessionId, revision);
    // Archive state is not activity: only the flag and its time change, never
    // the row's last-prompt `updatedAt`.
    this.commitArchiveFlag(sessionId, archived, archived ? Date.now() : undefined);
    try {
      await piClient.archiveSession({ sessionId, archived }, this.scope(sessionDir));
    } catch (error) {
      if (isRuntimeCurrent() && this.archiveRevisionById.get(sessionId) === revision && typeof previousArchived === 'boolean') {
        this.commitArchiveFlag(sessionId, previousArchived, previousArchivedAt);
      }
      throw error;
    } finally {
      if (this.archiveRevisionById.get(sessionId) === revision) this.archiveRevisionById.delete(sessionId);
    }
  }
  private commitArchiveFlag(sessionId: string, archived: boolean, archivedAt?: number) {
    this.commit({
      sessions: this.listWith(sessionId, { archived }),
      catalog: applyArchiveChange(this.state.catalog, sessionId, archived, archivedAt),
    });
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
    const isRuntimeCurrent = this.runtimeGuard();
    const sessionDir = this.resolveSessionDirectory(sessionId, directory);
    // `deleteSession` treats 404 as success, so an already-deleted session still commits locally.
    await piClient.deleteSession({ sessionId, ignoreMissing: true }, this.scope(sessionDir));
    if (!isRuntimeCurrent()) return;
    const selectedBefore = this.state.selectedSessionId;
    this.commitDeletion(sessionId, sessionDir);
    const selectedAfter = this.state.selectedSessionId;
    if (selectedAfter && selectedAfter !== selectedBefore) await this.hydrate(selectedAfter, this.runtimeGeneration);
  }
  async fork(sessionId: string, messageId?: string) {
    // Capture original title before fork so we can label the new branch.
    const originalTitle = this.listedSession(sessionId)?.title ?? this.state.catalog.byId.get(sessionId)?.title ?? '';
    const isRuntimeCurrent = this.runtimeGuard();
    const detail = await piClient.forkSession({ sessionId, ...(messageId ? { messageId } : {}) }, this.scope());
    if (!isRuntimeCurrent()) return;
    void this.adoptSession(detail, true);
    // Make the fork obvious in the sidebar / header. Keep the original title
    // and append " (Fork)" once — don't double-append on repeated forks.
    const newTitleRaw = detail.session.title?.trim() || originalTitle.trim() || 'Untitled';
    if (!newTitleRaw.includes('(Fork)')) {
      const forkTitle = `${newTitleRaw} (Fork)`;
      // Fire-and-forget rename; the detail is already shown optimistically.
      void this.rename(detail.session.id, forkTitle).catch(() => {});
    }
  }
  async navigate(sessionId: string, messageId: string) {
    // Capture the pre-navigation active branch for the dock. Use the
    // reducer's current messages so we preserve ordering without
    // comparing entry IDs (which are random hex). Fetch failure must
    // not synthesize an empty abandoned branch.
    const previous = this.state.reducer.bySession.get(sessionId);
    const previousMessages = previous ? [...previous.messages.values()] : [];
    const expected = this.runtimeGeneration;
    // Bump per-session navigation generation so a stale hydrate that
    // started before this navigate cannot restore the old tail afterwards.
    const navGen = (this.navigationGenerationById.get(sessionId) ?? 0) + 1;
    this.navigationGenerationById.set(sessionId, navGen);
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
      this.commitSession(hydrateSessionFromDetail(detail).session, detail, { replaceTranscript: true });
      const navigation = (detail as unknown as { navigation?: { targetEntryId: string; previousLeafId: string | null; newLeafId: string | null; editorText?: string } }).navigation;
      if (navigation && typeof navigation.targetEntryId === 'string' && detail.hasMoreBefore !== true) {
        const newIds = new Set(detail.messages.map((entry) => entry.message.id));
        const currentAbandoned = previousMessages
          .filter((msg) => !newIds.has(msg.id))
          .map((msg) => {
            const preview = (msg.text ?? '').trim().replace(/\s+/g, ' ').slice(0, 120) || '[No text]';
            const role = msg.role === 'assistant' ? 'assistant' as const : 'user' as const;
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
    const isRuntimeCurrent = this.runtimeGuard();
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
      await this.hydrate(sessionId, expected, { force: true });
      if (!isRuntimeCurrent()) throw new Error('Runtime changed before sending message.');
      existing = this.state.reducer.bySession.get(sessionId);
    }
    if ((!existing || existing.messages.size === 0) && !hasAuthoritativeCreatedEmptyTranscript) {
      await this.hydrate(sessionId, expected);
      if (!isRuntimeCurrent()) throw new Error('Runtime changed before sending message.');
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
    const nextSession: PiReducerSessionState = {
      ...(existing ?? {
        ...createReducerSession(sessionId, this.state.directory ?? this.listedSession(sessionId)?.directory ?? ''),
        lastSequence: this.state.reducer.lastSequence.get(sessionId) ?? -1,
      }),
      lifecycle: 'busy',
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
    this.state = { ...this.state, reducer: this.reducerWith(nextSession) };
    const generation = (this.promptGenerationById.get(sessionId) ?? 0) + 1;
    this.promptGenerationById.set(sessionId, generation);
    this.pendingPromptById.add(sessionId);
    this.promoteSession(sessionId, 'active', { reorder: true });
    this.touchSessionList(sessionId);
    this.commit({
      catalog: touchRecordUpdatedAt(applyLifecycleChange(this.state.catalog, sessionId, 'busy'), sessionId, Date.now(), {
        directory: nextSession.directory || this.state.directory || '',
        lifecycle: 'busy',
      }),
    }, [`session:${sessionId}`, TOPIC_CHROME]);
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
      if (!isRuntimeCurrent()) throw error;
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
          this.promoteSession(sessionId, 'settled');
          // The send failed, so no user echo will arrive: the pre-echo
          // window is abandoned with the prompt.
          this.commit(
            { reducer: this.reducerWith({ ...current, lifecycle: 'error', awaitingPromptEcho: undefined }) },
            [`session:${sessionId}`, TOPIC_CHROME],
          );
        }
      }
      throw error;
    }
  }
  /** The reducer state with one session's row replaced. */
  private reducerWith(session: PiReducerSessionState): PiReducerState {
    const bySession = new Map(this.state.reducer.bySession);
    bySession.set(session.sessionId, session);
    return { ...this.state.reducer, bySession };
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
      const settled = !isRunning(detail.lifecycle) && detail.isStreaming !== true;
      if (settled) {
        this.pendingPromptById.delete(sessionId);
        const current = this.state.reducer.bySession.get(sessionId);
        if (current && isRunning(current.lifecycle)) {
          // Settled with no live events: the prompt is abandoned, and with
          // it the pre-echo window.
          this.state = {
            ...this.state,
            reducer: this.reducerWith({ ...current, lifecycle: 'idle', awaitingPromptEcho: undefined }),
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
        if (again && this.pendingPromptById.has(sessionId) && this.isPromptAccepted(sessionId)) {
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

  async loadOlderMessages(sessionId: PiSessionId): Promise<boolean> {
    const inFlight = this.historyInflightById.get(sessionId);
    if (inFlight) return inFlight;
    const resident = this.state.reducer.bySession.get(sessionId);
    if (!resident?.hasMoreBefore || !resident.beforeCursor) return false;
    // A committed deletion is authoritative; never start (or continue) a
    // history page for a tombstoned session.
    if (this.isDeleted(sessionId)) return false;
    const isRuntimeCurrent = this.runtimeGuard();
    const expectedNavigation = this.navigationGenerationById.get(sessionId) ?? 0;
    const expectedCursor = resident.beforeCursor;
    const task = piClient.getSessionMessages(sessionId, { before: expectedCursor }, {
      directory: resident.directory,
      runtimeKey: getRuntimeKey(),
    }).then((detail) => {
      if (!isRuntimeCurrent()) return false;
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
      // What is resident wins over the page: it may hold newer live content.
      const withCurrent = <K, V>(older: Iterable<[K, V]>, newer: Iterable<[K, V]>) => new Map([...older, ...newer]);
      const parts = createReducerPartMap(page.parts);
      for (const [id, part] of current.parts) parts.set(id, part);
      // The cursor stays: a historical page does not claim coverage of live
      // events, and the row's own sequence can trail it (open requests
      // advance only the cursor), so moving it back would let a replayed
      // event apply twice.
      const merged: PiReducerSessionState = {
        ...current,
        messages: withCurrent(page.messages, current.messages),
        partOrder: withCurrent(page.partOrder, current.partOrder),
        parts,
        toolsByCallId: withCurrent(page.toolsByCallId, current.toolsByCallId),
        hasMoreBefore: page.hasMoreBefore === true,
        beforeCursor: page.beforeCursor,
      };
      this.touchLastAccess(sessionId);
      this.commit({ reducer: this.reducerWith(merged) }, [`session:${sessionId}`]);
      return merged.hasMoreBefore === true;
    }).finally(() => {
      if (this.historyInflightById.get(sessionId) === task) this.historyInflightById.delete(sessionId);
    });
    this.historyInflightById.set(sessionId, task);
    return task;
  }

  /** Records that a session was just touched — selected, hydrated, or
   *  received an event. Used by the deferred LRU eviction pass to keep
   *  recent activity resident and drop the longest-idle transcript when
   *  the soft cap is exceeded. The clock is a per-process counter rather
   *  than `Date.now()` so tabs hidden across boot still produce a stable
   *  total order. */
  private touchLastAccess(sessionId: PiSessionId) {
    this.lastAccessClock += 1;
    this.lastAccessById.set(sessionId, this.lastAccessClock);
  }

  private commitSessionDetail(detail: PiSessionDetailResponse): void {
    adoptRunTiming(detail.session.id, detail);
    this.commitSession(hydrateSessionFromDetail(detail).session, detail);
  }

  /**
   * Commit a session as the daemon reported it, with its catalog row.
   * `replaceTranscript` is for `sessions.navigate`: the daemon's active
   * branch is the truth and the old tail must go, where a plain hydrate
   * keeps newer resident content.
   */
  private commitSession(
    fetched: PiReducerSessionState,
    detail: PiSessionDetailResponse,
    { replaceTranscript = false }: { replaceTranscript?: boolean } = {},
  ) {
    const { sessionId } = fetched;
    // A committed deletion is authoritative: a late hydrate must not resurrect the row.
    if (this.isDeleted(sessionId)) return;
    this.cadence.flush();
    const existing = this.state.reducer.bySession.get(sessionId);
    let session = fetched;
    if (!replaceTranscript) {
      session = this.mergeWithResident(fetched, existing);
    } else if (existing) {
      session = {
        ...fetched,
        lastSequence: Math.max(fetched.lastSequence, existing.lastSequence),
        model: fetched.model ?? existing.model,
        thinking: fetched.thinking ?? existing.thinking,
        queue: existing.queue.steering > 0 || existing.queue.followUp > 0 ? existing.queue : fetched.queue,
      };
    }
    if (isRunning(session.lifecycle)) observeSessionActivityTiming(sessionId, 'active');
    this.hydratedSessionIds.add(sessionId);
    this.touchLastAccess(sessionId);

    const { selectedSessionId } = this.state;
    const lifecycle = catalogLifecycleFromReducer(session.lifecycle);
    let { catalog } = this.state;
    // Absent `inputState` means unknown (older server): keep the current value.
    if (detail.inputState && this.acceptPendingInputSequence(sessionId, detail.lastSequence)) {
      catalog = applyPendingInputObservation(catalog, sessionId, session.directory, detail.inputState.pending, detail.lastSequence);
    }
    if (!catalog.byId.has(sessionId)) catalog = upsertStubRecord(catalog, sessionId, session.directory, lifecycle);
    catalog = applyHydratedChange(catalog, sessionId, true);
    catalog = applyLifecycleChange(catalog, sessionId, lifecycle, session.retry);
    // The detail's total transcript length is authoritative. Adopting it
    // backfills rows first learned from pending-input stubs or lighter
    // listings, so every surface converges on the same display title.
    catalog = applyDetailMessageCount(catalog, sessionId, session.directory, detail.session.messageCount);
    // `connection` is owned by the bootstrap / reconnect paths, not by
    // hydration: a hydrate must not flip a `'loading'` window to `'ready'`
    // ahead of the SSE plug.
    this.commit({
      reducer: {
        ...this.reducerWith(session),
        lastSequence: new Map(this.state.reducer.lastSequence).set(sessionId, session.lastSequence),
      },
      error: null,
      focusPending: selectedSessionId !== sessionId
        && this.state.focusPending
        && !this.hydratedSessionIds.has(selectedSessionId ?? ''),
      hydratedSessionIds: new Set(this.hydratedSessionIds),
      sessionLoadErrorById: withoutKey(this.state.sessionLoadErrorById, sessionId),
      catalog,
    }, [`session:${sessionId}`, TOPIC_CHROME, TOPIC_DIALOGS]);
    this.scheduleIdleEviction();
  }

  private mergeWithResident(fetched: PiReducerSessionState, existing: PiReducerSessionState | undefined): PiReducerSessionState {
    return mergeHydratedSession(fetched, existing, {
      localSendPending: this.pendingPromptById.has(fetched.sessionId),
    });
  }

  /** Load a session's transcript. Overlapping calls for one session share a request. */
  private async hydrate(sessionId: PiSessionId, expected: number, options: HydrateOptions = {}): Promise<void> {
    // A committed deletion is authoritative: never start (or re-share) a
    // detail fetch for a tombstoned session.
    if (expected !== this.runtimeGeneration || this.isDeleted(sessionId)) return;
    const inflight = this.hydrateInflightById.get(sessionId);
    if (inflight) return inflight;
    const pending = this.hydrateUnshared(sessionId, expected, options).finally(() => {
      if (this.hydrateInflightById.get(sessionId) === pending) this.hydrateInflightById.delete(sessionId);
    });
    this.hydrateInflightById.set(sessionId, pending);
    return pending;
  }

  private async hydrateUnshared(sessionId: PiSessionId, expected: number, options: HydrateOptions): Promise<void> {
    const { known } = options;
    // Ownership comes from the session's own record (catalog row, then the
    // focused list) so a catalog-known session from another directory can
    // hydrate without a folder focus — the metadata backfill path relies on
    // this when no directory is focused yet.
    const directory = this.resolveSessionDirectory(sessionId) || this.directory();
    const attachedStream = this.stream;
    const isHydrated = this.state.reducer.bySession.has(sessionId) && this.hydratedSessionIds.has(sessionId);
    if (!options.force && attachedStream && isHydrated && !known) {
      // Opening a resident chat is not evidence the transport recovered.
      // A cluster error re-verifies through the owned reconnect path, which
      // commits 'ready' only from a verified health + snapshot + stream.
      if (this.state.connection === 'error') void this.reconnect(sessionId);
      else if (this.state.connection === 'ready' && this.state.error) this.commit({ error: null });
      return;
    }
    const navigationAtStart = this.navigationGenerationById.get(sessionId) ?? 0;
    // A deletion or a revert committed while the detail request was in
    // flight wins over the response.
    const isWanted = () => expected === this.runtimeGeneration
      && !this.isDeleted(sessionId)
      && (this.navigationGenerationById.get(sessionId) ?? 0) === navigationAtStart;
    const readDetail = async (): Promise<PiSessionDetailResponse | undefined> => {
      const asked = this.ownershipClock;
      const detail = await piClient.getSession(sessionId, { directory, runtimeKey: getRuntimeKey() });
      const isUsable = isWanted() && detail.session.id === sessionId && this.isResponseEpochCurrent(detail, asked);
      return isUsable ? detail : undefined;
    };
    this.clearSessionLoadError(sessionId);
    try {
      if (!attachedStream) {
        await this.attachWithSession(sessionId, directory, expected, options, isWanted, readDetail);
        return;
      }
      const detail = known ?? await readDetail();
      if (detail && isWanted() && (!known || this.isResponseEpochCurrent(known))) this.commitSessionDetail(detail);
    } catch (error) {
      if (expected !== this.runtimeGeneration) return;
      if (isSessionRuntimeConflictError(error)) {
        try {
          const detail = await readDetail();
          if (detail) this.commitSessionDetail(detail);
        } catch (retryError) {
          if (expected === this.runtimeGeneration) this.failSessionLoad(sessionId, asError(retryError));
        }
        return;
      }
      if (this.handleSessionRefusal(sessionId, directory, error)) return;
      // The attached stream owns cluster liveness and only clears
      // `connection: 'error'` on a health transition. A detail fetch that
      // fails while that stream is still attached (e.g. a resume-time
      // restore racing a waking network) fails this chat only; reporting it
      // cluster-wide would latch the error behind a healthy stream.
      if (attachedStream && this.stream === attachedStream && asError(error).code !== 'DAEMON_AUTH_FAILED') {
        this.failSessionLoad(sessionId, asError(error));
        return;
      }
      this.reportError(error);
    }
  }

  /** A failure that concerns one session only: a missing session is removed
   *  and navigated away from; one that another owner holds, or whose sandbox
   *  or transcript is unusable, stays selected and shows its load error. */
  private handleSessionRefusal(
    sessionId: PiSessionId,
    directory: string,
    error: unknown,
    buffered: readonly PiSessionEvent[] = [],
  ): boolean {
    if (isInvalidSessionError(error)) {
      this.handleInvalidSession(sessionId, directory, this.runtimeGeneration, buffered);
      return true;
    }
    if (!isSessionScopedRefusal(error)) return false;
    this.commitEvents(buffered);
    this.failSessionLoad(sessionId, error);
    return true;
  }

  /** First attach: open the runtime's event stream together with a session. */
  private async attachWithSession(
    sessionId: PiSessionId,
    directory: string,
    expected: number,
    options: HydrateOptions,
    isWanted: () => boolean,
    readDetail: () => Promise<PiSessionDetailResponse | undefined>,
  ): Promise<void> {
    // Events that arrive while the detail is loading wait for it, and then go
    // through the same path as live ones: applied directly they would skip
    // project-stream epoch checks, stream ownership and `session.moved`.
    let buffered: PiSessionEvent[] | null = [];
    const streamGeneration = ++this.streamGeneration;
    const isCurrentAttach = this.runtimeGuard();
    const attached = await bootstrapPiSession({
      directory,
      sessionId,
      runtimeKey: getRuntimeKey(),
      initialHealth: options.initialHealth,
      initialDetail: options.initialDetail,
      handlers: {
        ...this.ownedStreamHandlers(streamGeneration, (event) => {
          // A draft session's events are never committed into the reducer and
          // catalog; `apply` routes them to draft listeners.
          if (buffered && event.draft !== true) buffered.push(event);
          else this.apply(event);
        }),
        onDisconnect: () => {
          if (isCurrentAttach() && streamGeneration === this.streamGeneration) {
            void this.reconnect(this.state.selectedSessionId ?? sessionId);
          }
        },
      },
    });
    const keepStream = () => {
      this.stream = attached.stream;
      const events = buffered ?? [];
      buffered = null;
      return events;
    };
    try {
      if (!isCurrentAttach() || streamGeneration !== this.streamGeneration) return;
      let { known } = options;
      if (known && attached.detail) {
        // The answer handed in can come from a daemon that restarted before
        // this stream opened. The bootstrap read the session from the
        // running one, whose lifetime decides which answer is used.
        this.handleVerifiedEpochChange(attached.streamEpoch);
        if (!this.isResponseEpochCurrent(known)) known = undefined;
      }
      const detail = known ?? attached.detail ?? await readDetail();
      if (!detail || !isWanted()) return;
      const events = keepStream();
      this.commitSessionDetail(detail);
      this.commitEvents(events);
    } catch (error) {
      if (expected !== this.runtimeGeneration) return;
      // The daemon has just answered, so a failed read says nothing about
      // the connection: a stale deep link cannot block the rest of the
      // runtime. Keep the stream and the events of the other sessions.
      if (isInvalidSessionError(error) || isSessionScopedRefusal(error)) {
        this.handleSessionRefusal(sessionId, directory, error, keepStream());
        return;
      }
      if (asError(error).code !== 'DAEMON_REQUEST_FAILED') throw error;
      this.commitEvents(keepStream());
      this.failSessionLoad(sessionId, asError(error));
    } finally {
      if (this.stream !== attached.stream) attached.stream.dispose();
    }
  }

  private markStreamReconnected() {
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
    this.commit({ connection: 'ready', error: null });
  }

  private async reconnect(sessionId: PiSessionId) {
    if (this.recovering) return;
    this.recovering = true;
    this.cadence.flush();
    const isRuntimeCurrent = this.runtimeGuard();
    const disconnectedStream = this.stream;
    const readyRevision = this.streamReadyRevision;
    const replacementStreamGeneration = this.streamGeneration + 1;
    // The replacement's callbacks count from the moment it opens, while it
    // still has the generation before its own, unless the old stream came back.
    const callbackIsCurrent = () => isRuntimeCurrent() && (
      this.streamGeneration === replacementStreamGeneration
      || (this.streamGeneration === replacementStreamGeneration - 1 && readyRevision === this.streamReadyRevision)
    );
    const whenCurrent = <T extends unknown[]>(handler: (...args: T) => void) => (...args: T) => {
      if (callbackIsCurrent()) handler(...args);
    };
    let authRequired = false;
    // The daemon marks a snapshot with `resync: true` exactly when the
    // requested replay cursor could not be served (window expired or a
    // daemon restart reset the sequence). Observing it means the replay
    // does NOT cover the disconnect gap and recovery is required.
    let resyncObserved = false;
    try {
      const { detail, epoch, stream } = await reconnectPiSession({
        directory: this.directory(),
        sessionId,
        runtimeKey: getRuntimeKey(),
        lastKnownSequence: this.streamCursor(),
        streamEpoch: this.streamEpoch ?? undefined,
        cursor: this.projectEventCursor,
        handlers: {
          onEvent: whenCurrent((event: PiSessionEvent) => {
            if (!resyncObserved && event.name === 'session.snapshot' && event.payload.snapshot.resync === true) {
              resyncObserved = true;
              // Replay miss: reconcile every known directory catalog and the
              // residents hydrated at this point.
              this.queueSyncRecovery({ directories: this.knownDirectories(), residents: this.hydratedSessionIds });
              // The replay missed events, so a draft listener may have missed
              // its draft's reports or the runtime's end: start the draft over.
              this.emitDraftReset();
            }
            this.apply(event);
          }),
          onDisconnect: whenCurrent(() => void this.reconnect(this.state.selectedSessionId ?? sessionId)),
          onReconnect: () => {
            if (isRuntimeCurrent() && this.streamGeneration === replacementStreamGeneration) this.markStreamReconnected();
          },
          onAuthRequired: whenCurrent(() => {
            authRequired = true;
            this.handleStreamAuthRequired();
          }),
          // A restarted daemon may send no frame at all for a session it no
          // longer holds, so this can be the only signal of the restart.
          onEpochChange: whenCurrent((next: string) => this.handleVerifiedEpochChange(next)),
        },
      });
      if (!isRuntimeCurrent() || readyRevision !== this.streamReadyRevision) {
        stream.dispose();
        return;
      }
      // The new daemon's sequence space is unrelated to the old one. Reset
      // residents and cursors BEFORE merging the lower snapshot baseline so
      // it is accepted.
      const epochChanged = this.applyVerifiedEpochChange(epoch) !== null;
      disconnectedStream?.dispose();
      this.streamGeneration = replacementStreamGeneration;
      this.stream = stream;
      this.commitReconnectedSession(detail, epochChanged);
      if (epochChanged) this.publishSyncRecoveryState();
    } catch (error) {
      if (isRuntimeCurrent() && readyRevision === this.streamReadyRevision && !authRequired) this.reportError(error);
    } finally {
      this.recovering = false;
    }
  }

  /**
   * Merge the open session as read during a reconnect and mark the cluster
   * ready. Nothing else needs a reload: a contiguous replay from this
   * client's own cursor covers every event it missed, and a replay miss or
   * epoch change has queued a recovery.
   */
  private commitReconnectedSession(detail: PiSessionDetailResponse, epochChanged: boolean): void {
    const sessionId = detail.session.id;
    const stream = projectStreamOf(detail);
    // Disk history read while the project's sandbox cannot run is committed
    // only while no project stream numbers the session, and binds it to none.
    // Any other detail must come from its daemon's running lifetime, and
    // state the session carried from another daemon is reset before the merge.
    const isReadOnly = stream !== undefined && !stampedEpochOf(detail);
    const isAccepted = isReadOnly
      ? !this.projectStreamBySession.has(sessionId)
      : stream === undefined || this.isStreamEpochCurrent(stream, detail.streamEpoch);
    let { reducer, catalog } = this.state;
    let settled = false;
    if (isAccepted) {
      if (!isReadOnly) this.moveSessionToStream(sessionId, stream);
      adoptRunTiming(sessionId, detail);
      const previous = this.state.reducer.bySession.get(sessionId);
      const merged = this.mergeWithResident(hydrateSessionFromDetail(detail).session, previous);
      reducer = {
        ...this.reducerWith(merged),
        lastSequence: new Map(this.state.reducer.lastSequence).set(sessionId, merged.lastSequence),
      };
      this.touchLastAccess(sessionId);
      this.hydratedSessionIds.add(sessionId);
      settled = isRunning(previous?.lifecycle) && !isRunning(merged.lifecycle);
      // The resumed cursor can skip lifecycle events the snapshot already
      // covers, so the snapshot is the only settle signal: mirror it into the
      // catalog row, as a hydrate commit does.
      catalog = applyLifecycleChange(this.state.catalog, sessionId, catalogLifecycleFromReducer(merged.lifecycle), merged.retry);
    }
    this.recordClusterConnectionChange('ready');
    this.commit({
      reducer,
      catalog,
      connection: 'ready',
      error: null,
      hydratedSessionIds: new Set(this.hydratedSessionIds),
    }, [TOPIC_CHROME, TOPIC_DIALOGS, `session:${sessionId}`, ...(epochChanged ? [TOPIC_CATALOG] : [])]);
    // Replay may have missed the `session.input` frames from the gap.
    this.refreshPendingInputList();
    if (settled) this.promoteSession(sessionId, 'settled');
    // A send the daemon accepted keeps the row busy through the merge above;
    // an idle snapshot is only a hint for it. Confirm from a detail read
    // taken after acceptance, as an idle listing does.
    if (isAccepted && this.pendingPromptById.has(sessionId) && this.isPromptAccepted(sessionId) && !isRunning(detail.lifecycle)) {
      this.reconcileAcceptedPromptFromList(sessionId);
    }
    this.scheduleIdleEviction();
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

  /** Take over new state and tell its listeners; a catalog that changed
   *  always reaches the catalog's. */
  private commit(patch: Partial<PiSessionStoreState>, topics: readonly string[] = [TOPIC_CHROME]): void {
    const catalogChanged = patch.catalog !== undefined && patch.catalog !== this.state.catalog;
    this.state = { ...this.state, ...patch };
    this.emit(catalogChanged ? [...topics, TOPIC_CATALOG] : topics);
  }

  private observeActivity(event: PiSessionEvent) {
    if (event.name === 'session.lifecycle') {
      const { state } = event.payload;
      adoptRunTiming(event.sessionId, { ...event.payload, lifecycle: state });
      this.promoteSession(event.sessionId, isRunning(state) ? 'active' : 'settled', {
        notification: state === 'idle' || state === 'error'
          ? {
              kind: state === 'error' ? 'error' : 'completion',
              sequence: event.sequence,
              directory: event.directory,
            }
          : undefined,
      });
    } else if (event.name === 'session.snapshot') {
      const { snapshot } = event.payload;
      const lifecycle = snapshot.lifecycle ?? (snapshot.isStreaming ? 'busy' : 'idle');
      adoptRunTiming(event.sessionId, { ...snapshot, lifecycle });
      this.promoteSession(event.sessionId, isRunning(lifecycle) || snapshot.isStreaming ? 'active' : 'settled');
    } else if (event.name === 'assistant.message.start') {
      this.promoteSession(event.sessionId, 'active');
    } else if (event.name === 'session.interrupted') {
      this.promoteSession(event.sessionId, 'settled');
    } else if (event.name === 'session.openUrl') {
      this.openRequests.notify(event);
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
   * Drop pre-echo markers from resident rows. A cluster rebuilt for the same
   * runtime keeps its transcripts while prompt tracking resets, so a stale
   * marker must not survive it.
   */
  private stripAwaitingPromptEchoMarkers(): void {
    const { reducer } = this.state;
    if (![...reducer.bySession.values()].some((session) => session.awaitingPromptEcho !== undefined)) return;
    const bySession = new Map(reducer.bySession);
    for (const [id, session] of bySession) {
      if (session.awaitingPromptEcho !== undefined) bySession.set(id, { ...session, awaitingPromptEcho: undefined });
    }
    this.state = { ...this.state, reducer: { ...reducer, bySession } };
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
    // Force the fetch: a live event may already have created a one-turn
    // resident row, which would otherwise look like a warm transcript and
    // skip getSession. Overlay still unions the JSONL log onto that turn.
    void this.hydrate(sessionId, this.runtimeGeneration, { force: true }).finally(() => {
      this.restoringTranscriptById.delete(sessionId);
    });
  }

  private commitEvents(events: readonly PiSessionEvent[]) {
    if (events.length === 0) return;
    // Sessions reset because their owning daemon changed publish and
    // re-fetch once the batch has committed.
    for (const move of this.commitEventBatch(events)) this.finishMovedSessions(move);
  }

  private commitEventBatch(events: readonly PiSessionEvent[]): ReturnType<PiSessionStore['resetMovedSessionState']>[] {
    const moves: ReturnType<PiSessionStore['resetMovedSessionState']>[] = [];
    let working = this.state.reducer;
    const restoreIds = new Set<PiSessionId>();
    const extensionCatalogChanges = new Map<string, { providers: boolean; resources: boolean; commands: boolean }>();
    // Events accepted this batch mirror into the catalog; rejected, skipped,
    // and tombstoned events must not (see applyCatalogFromEvents).
    let acceptedEvents: PiSessionEvent[] = [];
    const surfaceDismissals: ExtensionSurfaceDismissal[] = [];
    const deletedIds = new Map<PiSessionId, string>();
    const deletedInBatchByEpoch = new Map<string | undefined, Set<PiSessionId>>();
    for (const event of events) {
      if (event.name !== 'session.deleted') continue;
      const epoch = stampedEpochOf(event);
      const ids = deletedInBatchByEpoch.get(epoch) ?? new Set<PiSessionId>();
      ids.add(event.sessionId);
      deletedInBatchByEpoch.set(epoch, ids);
    }
    let epochChangedResidents: PiSessionId[] | null = null;
    // Drop sessions whose owning daemon changed, from both the committed
    // state and this batch's work.
    const resetInBatch = (ids: readonly PiSessionId[]) => {
      moves.push(this.resetMovedSessionState(ids));
      for (const id of ids) {
        working = withoutReducerSession(working, id);
        restoreIds.delete(id);
      }
      acceptedEvents = acceptedEvents.filter((event) => !ids.includes(event.sessionId));
    };
    for (const event of events) {
      const eventStream = projectStreamOf(event);
      if (event.name === 'session.moved') {
        // A server notice that the session changed daemons: its live state
        // is numbered by the old owner, so drop it and re-fetch.
        resetInBatch([event.sessionId]);
        this.setSessionStream(event.sessionId, undefined, true);
        continue;
      }
      const eventEpoch = stampedEpochOf(event);
      if (eventStream !== undefined) {
        // A project daemon's frame: checked against that stream's epoch,
        // never the main one. Its restart resets only its own sessions.
        if (!eventEpoch) continue;
        if (!this.acceptProjectStreamEpoch(eventStream, eventEpoch, event.name === 'session.snapshot' ? resetInBatch : undefined)) continue;
        if (this.projectStreamBySession.get(event.sessionId) !== eventStream) {
          if (this.hasSessionLiveState(event.sessionId, working)) resetInBatch([event.sessionId]);
          this.setSessionStream(event.sessionId, eventStream);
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
          epochChangedResidents = [...(epochChangedResidents ?? []), ...this.resetForEpochChange()];
          // The reset discards the batch's old-epoch work: cursors and rows
          // from the previous lifetime are incompatible with the new one.
          working = createReducerState();
          restoreIds.clear();
          extensionCatalogChanges.clear();
          // Deletions accepted from the displaced epoch must not commit after
          // the reducer baseline resets to the new daemon lifetime.
          deletedIds.clear();
          acceptedEvents = [];
        }
        if (eventEpoch) this.adoptStreamEpoch(eventEpoch);
        // A main frame for a session last numbered by a project daemon: the
        // session came back to the main daemon without a notice.
        if (this.projectStreamBySession.has(event.sessionId)) {
          resetInBatch([event.sessionId]);
          this.setSessionStream(event.sessionId, undefined);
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
        acceptedEvents.push(event);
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
      if (event.name === 'extension.catalog') {
        const previous = extensionCatalogChanges.get(event.directory);
        extensionCatalogChanges.set(event.directory, {
          providers: previous?.providers || event.payload.providers === true,
          resources: previous?.resources || event.payload.resources === true,
          commands: previous?.commands || event.payload.commands === true,
        });
      }
      // A terminal prompt event abandons the pre-echo window: the busy state
      // no longer belongs to an unborn turn. Lifecycle busy and an assistant
      // `assistant.message.start` must not clear (they can arrive before the
      // echo). Once the echoed user message (or a snapshot containing it) is
      // applied the selector already reads false; drop the marker then too so
      // it does not cost a transcript scan on every streamed token.
      const terminalPromptEvent = event.name === 'session.error'
        || event.name === 'session.interrupted'
        || (event.name === 'session.lifecycle' && !isRunning(event.payload.state));
      // The daemon reports the run itself from here on.
      if (terminalPromptEvent || event.name === 'assistant.message.start' || event.name === 'session.lifecycle') {
        this.pendingPromptById.delete(event.sessionId);
      }
      const mayCarryEcho = (event.name === 'assistant.message.start' && event.payload.role === 'user')
        || event.name === 'session.snapshot';
      if (terminalPromptEvent || mayCarryEcho) {
        const session = working.bySession.get(event.sessionId);
        if (session?.awaitingPromptEcho !== undefined && (terminalPromptEvent || !selectAwaitingPromptEcho(session))) {
          working = withReducerSession(working, { ...session, awaitingPromptEcho: undefined });
        }
      }
      if (
        this.pendingPromptById.has(event.sessionId)
        && event.name === 'session.snapshot'
        && !event.payload.snapshot.isStreaming
      ) {
        // A snapshot taken before the send reached Pi must not settle the row.
        const session = working.bySession.get(event.sessionId);
        if (session && !isRunning(session.lifecycle)) working = withReducerSession(working, { ...session, lifecycle: 'busy' });
        this.promoteSession(event.sessionId, 'active');
        continue;
      }
      this.observeActivity(event);
      // Live events keep a session recent, so it survives eviction even
      // when the user is not looking at it.
      this.touchLastAccess(event.sessionId);
    }
    // An epoch change is authoritative even when the snapshot that
    // established it changed nothing: publish the reset all the same.
    if (acceptedEvents.length === 0 && !epochChangedResidents) return moves;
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
      if (Number.isSafeInteger(event.sequence)) raiseSequence(this.lifecycleSequenceById, event.sessionId, event.sequence);
    }
    // Mirror accepted events into the catalog. Lifecycle transitions flip
    // a row's `lifecycle`; `session.updated` and the first remote user
    // message fill title. Last-prompt recency is owned by `prompt()` locally
    // and by user-message starts from other devices. Only events accepted
    // this batch mirror — a tombstoned or same-batch-deleted session, or a
    // stale-epoch event, must not resurrect a catalog row here.
    const nextCatalog = this.applyCatalogFromEvents(acceptedEvents, working);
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
    const inputEvents = acceptedEvents.filter((event) => event.name === 'session.input');
    const pendingInputTransitions = this.pendingInputTransitionsOf(inputEvents, nextCatalog);
    const topics = [...new Set(acceptedEvents.map((event) => `session:${event.sessionId}`))];
    if (acceptedEvents.some((event) => event.name === 'extension.dialog' || event.name === 'extension.dialog.dismiss' || event.name === 'session.snapshot')) {
      topics.push(TOPIC_DIALOGS);
    }
    if (epochChangedResidents) {
      // The reset may already have settled carried-over catalog rows.
      topics.push(TOPIC_CHROME, TOPIC_CATALOG, ...epochChangedResidents.map((id) => `session:${id}`));
    }
    this.commit({ catalog: nextCatalog }, topics);
    this.emitPendingInputTransitions(pendingInputTransitions);
    for (const dismissal of surfaceDismissals) this.extensionSurfaceDismissals.notify(dismissal);
    this.requestNeedingSessionMetadataBackfill(inputEvents.map((event) => event.sessionId));
    this.scheduleIdleEviction();
    for (const sessionId of restoreIds) this.restoreTranscript(sessionId);
    if (epochChangedResidents) {
      // Verified epoch change: reconcile every known directory catalog and
      // re-fetch the residents that were hydrated before the reset. Selected
      // session first, bounded concurrency; failed scopes keep a retry
      // obligation.
      this.queueSyncRecovery({ directories: this.knownDirectories(), residents: epochChangedResidents });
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
    return moves;
  }

  /**
   * The pending-input transitions a batch's accepted `session.input` events
   * caused: walk each session's events in order from its catalog value before
   * the batch. `opened` fires on null/unknown -> summary, `cleared` on
   * summary -> null; a changed count or `since` fires nothing. When the walk
   * ends somewhere else than the row that will be committed (gating rejected
   * an event), only the two ends are compared, so nothing spurious fires.
   */
  private pendingInputTransitionsOf(
    events: readonly Extract<PiSessionEvent, { name: 'session.input' }>[],
    nextCatalog: PiSessionCatalogState,
  ): PendingInputTransition[] {
    const transitions: PendingInputTransition[] = [];
    for (const sessionId of new Set(events.map((event) => event.sessionId))) {
      const sessionEvents = events.filter((event) => event.sessionId === sessionId);
      const committed = nextCatalog.byId.get(sessionId);
      if (!committed) {
        // A listing dropped the row of a session this store reported
        // `opened`: a live `null` changes no row, but its alert must close.
        // (A deleted row already emitted `cleared` in `commitDeletion`.)
        const last = sessionEvents[sessionEvents.length - 1];
        const directory = this.openedPendingInputById.get(sessionId);
        if (
          directory !== undefined
          && last.payload.pending === null
          && this.pendingInputSequenceById.get(sessionId) === last.sequence
        ) transitions.push({ type: 'cleared', sessionId, directory, pending: null });
        continue;
      }
      if (nextCatalog === this.state.catalog) continue;
      const { directory } = committed;
      const transitionOf = (
        before: PiPendingInputSummary | null | undefined,
        after: PiPendingInputSummary | null | undefined,
        serverNow?: number,
      ): PendingInputTransition[] => {
        if (before == null && after != null) {
          return [{ type: 'opened', sessionId, directory, pending: after, ...(serverNow !== undefined ? { serverNow } : {}) }];
        }
        return before != null && after == null ? [{ type: 'cleared', sessionId, directory, pending: null }] : [];
      };
      const before = this.state.catalog.byId.get(sessionId)?.pendingInput;
      let current = before;
      const walked: PendingInputTransition[] = [];
      for (const { payload } of sessionEvents) {
        // A malformed summary is unknown and changes nothing.
        if (payload.pending !== null && !isValidPendingInputSummary(payload.pending)) continue;
        const { serverNow } = payload;
        const hasServerNow = typeof serverNow === 'number' && Number.isFinite(serverNow) && serverNow > 0;
        walked.push(...transitionOf(current, payload.pending, hasServerNow ? serverNow : undefined));
        current = payload.pending;
      }
      transitions.push(...(pendingInputEqual(current, committed.pendingInput) ? walked : transitionOf(before, committed.pendingInput)));
    }
    return transitions;
  }

  /**
   * Mirror accepted events into the catalog: lifecycle, title, title
   * generation, pending input, and the recency of a user message.
   *
   * A running session whose folder has not been listed yet gets a stub row,
   * so the sidebar shows it busy rather than not at all; the folder's listing
   * replaces the stub and keeps a non-idle lifecycle. Title changes leave
   * the last-prompt recency alone.
   */
  private applyCatalogFromEvents(
    events: readonly PiSessionEvent[],
    working: PiReducerState,
  ): PiSessionCatalogState {
    let catalog = this.state.catalog;
    for (const event of events) {
      const { sessionId, directory } = event;
      // A deletion in this batch owns the row; nothing may bring it back.
      if (this.deletedSessionIds.has(sessionId)) continue;
      const session = working.bySession.get(sessionId);
      const stubLifecycle = lifecycleFromEvent(event);
      if (stubLifecycle !== undefined && !catalog.byId.has(sessionId)) {
        catalog = upsertStubRecord(catalog, sessionId, directory, stubLifecycle);
      }
      // A hydrated session's reducer lifecycle is live state (content events
      // can move it, e.g. retry clearing on first output). A cold session's
      // reducer entry may be a skeleton created by a content delta with a
      // default idle lifecycle; only a lifecycle-bearing event may move its
      // row, so an accurate busy row is not overwritten mid-stream. A retry
      // ends with the first output, which is not such an event: the reducer
      // then turns busy, and the row follows.
      const retryEnded = session?.lifecycle === 'busy' && catalog.byId.get(sessionId)?.lifecycle === 'retry';
      if (session && (this.hydratedSessionIds.has(sessionId) || affectsCatalogLifecycle(event) || retryEnded)) {
        catalog = applyLifecycleChange(catalog, sessionId, catalogLifecycleFromReducer(session.lifecycle), session.retry);
      }
      // The row is pending input's only home: an unknown id gains a stub, so
      // the session shows up before its folder is listed. A snapshot without
      // `inputState` (older daemon) means unknown and keeps the value.
      const inputState = event.name === 'session.input'
        ? event.payload
        : event.name === 'session.snapshot' ? event.payload.snapshot.inputState : undefined;
      if (inputState && this.acceptPendingInputSequence(sessionId, event.sequence)) {
        catalog = applyPendingInputObservation(catalog, sessionId, directory, inputState.pending, event.sequence);
      }
      const existing = catalog.byId.get(sessionId);
      if (event.name === 'session.snapshot') {
        // Title generation is reported only as events, so a client that
        // missed its end while detached clears the flag at this baseline.
        catalog = applyTitleGenerating(catalog, sessionId, false);
      } else if (event.name === 'session.title') {
        catalog = applyTitleGenerating(catalog, sessionId, event.payload.generating === true);
      } else if (event.name === 'session.updated') {
        const title = event.payload.title?.trim();
        if (title) {
          if (!existing) catalog = upsertStubRecord(catalog, sessionId, directory, 'idle');
          catalog = applyTitleChange(catalog, sessionId, title, existing?.updatedAt ?? Date.now());
        } else if (existing) {
          // Pi cleared the name: back to the title from the first prompt.
          catalog = applyTitleChange(catalog, sessionId, deriveSessionTitle(existing.preview ?? ''), existing.updatedAt);
        }
      } else if (event.name === 'assistant.message.start' && event.payload.role === 'user') {
        catalog = touchRecordUpdatedAt(catalog, sessionId, Date.now(), { directory, lifecycle: 'busy' });
        const touched = catalog.byId.get(sessionId);
        const derived = deriveSessionTitle(event.payload.text ?? '');
        if (derived && touched && !touched.title.trim()) {
          catalog = applyTitleChange(catalog, sessionId, derived, touched.updatedAt);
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

  /** Drop the longest-idle transcripts above the cap. Their catalog rows stay. */
  private evictIdleTranscripts(): void {
    const { bySession, lastSequence } = this.state.reducer;
    const excess = bySession.size - PI_TRANSCRIPT_EVICTION_SOFT_CAP;
    if (excess <= 0) return;
    // Running sessions, and those with a question or an extension surface
    // that still waits for the user, must keep what they show.
    const isProtected = (session: PiReducerSessionState) => session.sessionId === this.state.selectedSessionId
      || isRunning(session.lifecycle)
      || session.extensionDialogs.length > 0
      || (session.extensionSurfaces?.size ?? 0) > 0
      || this.state.catalog.byId.get(session.sessionId)?.pendingInput != null
      || this.pendingPromptById.has(session.sessionId);
    const lastAccess = (sessionId: PiSessionId) => this.lastAccessById.get(sessionId) ?? 0;
    const evictedIds = [...bySession.entries()]
      .filter(([, session]) => !isProtected(session))
      .map(([sessionId]) => sessionId)
      .sort((left, right) => lastAccess(left) - lastAccess(right))
      .slice(0, excess);
    if (evictedIds.length === 0) return;
    const kept = new Map(bySession);
    let { catalog } = this.state;
    for (const sessionId of evictedIds) {
      kept.delete(sessionId);
      this.hydratedSessionIds.delete(sessionId);
      this.lastAccessById.delete(sessionId);
      this.activityPhaseById.delete(sessionId);
      catalog = applyHydratedChange(catalog, sessionId, false);
    }
    this.commit({
      reducer: { bySession: kept, lastSequence },
      hydratedSessionIds: new Set(this.hydratedSessionIds),
      catalog,
    }, [TOPIC_CHROME, ...evictedIds.map((id) => `session:${id}`)]);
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
    void this.reconnect(sessionId);
  }
  private resetForRuntime() {
    this.catalogCache.flush();
    this.emitDraftReset();
    this.resetLiveRuntimeState();
    this.state = initialSessionStoreState(this.readCachedCatalog(getRuntimeKey()));
    // Broadcast so every subscriber sees the runtime switch before the
    // cluster rebuilds; listener sets stay intact for the new runtime.
    this.emitBroadcast();
  }
  /** Notify the listeners of these topics, and those of every change, once each. */
  private emit(topics: readonly string[]): void {
    if (topics.length === 0) return;
    if (topics.includes(TOPIC_CATALOG)) {
      this.catalogCache.schedule(getRuntimeKey(), this.state.catalog);
    }
    this.notifyTopics([...topics, TOPIC_BROADCAST]);
  }
  private notifyTopics(topics: Iterable<string>): void {
    const listeners = new Set<Listener>();
    for (const topic of topics) {
      for (const listener of this.listenersByTopic.get(topic) ?? []) listeners.add(listener);
    }
    for (const listener of listeners) listener();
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
    this.notifyTopics([...this.listenersByTopic.keys()]);
  }
}
