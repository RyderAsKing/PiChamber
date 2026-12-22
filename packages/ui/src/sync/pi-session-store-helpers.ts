import {
  aliasSyntheticUserIfPersisted,
  createReducerPartMap,
  createReducerState,
  type PiReducerSessionState,
} from '@/lib/pi/event-reducer';
import { PiRequestError } from '@/lib/pi/client';
import type { PiSessionLifecycleState } from '@/lib/pi/types';
import {
  initialCatalog,
  type LiveSessionLifecycle,
  type PiSessionCatalogState,
} from '@/sync/pi-session-catalog';
import {
  FOCUS_RETRY_DELAY_MS,
  type PiSessionStoreState,
} from './pi-session-store-types';

/**
 * Narrow the reducer's `PiSessionLifecycleState` to the catalog's
 * `LiveSessionLifecycle`. The reducer carries `'interrupted'` for sessions
 * whose assistant turn ended without a final tool (e.g. daemon crash); the
 * catalog treats those as `'idle'` because the session is no longer
 * running. Any unknown future state falls back to `'idle'` rather than
 * claiming authoritative activity.
 */
export const catalogLifecycleFromReducer = (
  lifecycle: PiSessionLifecycleState
): LiveSessionLifecycle => {
  if (lifecycle === 'busy' || lifecycle === 'retry') return lifecycle;
  if (lifecycle === 'error') return 'error';
  return 'idle';
};

/**
 * Extract the catalog lifecycle a stub row should carry when an event
 * arrives for an unlisted session. `session.lifecycle` is the authoritative
 * source; `assistant.message.start` implies busy; everything else returns
 * `undefined` so we do not synthesize stubs from token deltas.
 */
export const lifecycleFromEvent = (
  event: { name: string; payload: unknown }
): LiveSessionLifecycle | undefined => {
  if (event.name === 'session.lifecycle') {
    const state = event.payload && typeof event.payload === 'object'
      ? (event.payload as { state?: unknown }).state
      : undefined;
    if (state === 'busy' || state === 'retry' || state === 'error') return state;
    if (state === 'idle') return 'idle';
    return undefined;
  }
  if (event.name === 'assistant.message.start') return 'busy';
  if (event.name === 'session.error') return 'error';
  return undefined;
};

export const asError = (error: unknown): PiRequestError => {
  if (error instanceof PiRequestError) return error;
  if (error instanceof Error) return new PiRequestError('DAEMON_REQUEST_FAILED', error.message);
  // Bootstrap reports failures as plain `{ code, message }`. Losing the code
  // would turn an incompatible server into a failure worth retrying.
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return new PiRequestError(
    typeof code === 'string' ? code : 'DAEMON_REQUEST_FAILED',
    typeof message === 'string' ? message : undefined,
  );
};

export const isInvalidSessionError = (error: unknown): error is PiRequestError =>
  error instanceof PiRequestError && error.code === 'INVALID_SESSION';

export const isSessionInUseError = (error: unknown): error is PiRequestError =>
  error instanceof PiRequestError && error.code === 'SESSION_IN_USE';

/**
 * Refusals that concern one session and say nothing about the connection:
 * another PiChamber instance holds it (`SESSION_IN_USE`), its project is
 * sandboxed and the sandbox cannot start (`SANDBOX_UNAVAILABLE`), or its
 * transcript exists but cannot be read (`MALFORMED_SESSION_JSONL`,
 * `SESSION_JSONL_UNREADABLE`). A load that fails this way fails that chat
 * only; the runtime stays connected and the session keeps its row.
 */
export const isSessionScopedRefusal = (error: unknown): error is PiRequestError =>
  error instanceof PiRequestError
  && (
    error.code === 'SESSION_IN_USE'
    || error.code === 'SANDBOX_UNAVAILABLE'
    || isSessionTranscriptError(error)
  );

/** The session's transcript is on disk but could not be read or parsed. */
const isSessionTranscriptError = (error: unknown): error is PiRequestError =>
  error instanceof PiRequestError
  && (error.code === 'MALFORMED_SESSION_JSONL' || error.code === 'SESSION_JSONL_UNREADABLE');

export const isSessionRuntimeConflictError = (
  error: unknown
): error is PiRequestError =>
  error instanceof PiRequestError && error.code === 'SESSION_RUNTIME_CONFLICT';

export const delayBeforeRetry = async (): Promise<void> => {
  if (FOCUS_RETRY_DELAY_MS <= 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, FOCUS_RETRY_DELAY_MS));
};

export const initialSessionStoreState = (
  catalog: PiSessionCatalogState = initialCatalog()
): PiSessionStoreState => ({
  directory: null,
  sessions: [],
  selectedSessionId: null,
  reducer: createReducerState(),
  connection: 'loading',
  error: null,
  hydratedSessionIds: new Set(),
  sessionLoadErrorById: new Map(),
  focusPending: false,
  sessionsListStatus: 'idle',
  catalog,
  syncReadiness: 'ready',
  syncRecovery: { directories: [], residents: [] },
});

export const mergeHydratedSession = (
  fetched: PiReducerSessionState,
  existing: PiReducerSessionState | undefined,
  options: { localSendPending?: boolean } = {}
): PiReducerSessionState => {
  if (!existing) return fetched;
  if (existing.sessionId !== fetched.sessionId) return fetched;
  // A live local turn is overlaid onto a detail that still reports the turn
  // running. A detail at or past the local cursor that reports the turn
  // settled is authoritative instead: it settles a turn whose lifecycle
  // events this client missed. A send the daemon has not yet taken keeps the
  // local turn, since the detail may predate it.
  const fetchedSettled =
    fetched.lifecycle !== 'busy'
    && fetched.lifecycle !== 'retry'
    && fetched.streamingMessages.size === 0
    && fetched.lastSequence >= existing.lastSequence
    && options.localSendPending !== true;
  const liveTurn =
    (existing.lifecycle === 'busy' || existing.lifecycle === 'retry')
    && !fetchedSettled;
  const preserveExisting =
    liveTurn || existing.lastSequence > fetched.lastSequence;
  // A fetch can finish behind an already accepted live extension event. The
  // detail response has no way to represent that newer event, so do not let
  // stale hydration erase the status that the user is looking at.
  const preserveExistingExtensionState = existing.lastSequence > fetched.lastSequence;
  const preservePagedHistory = fetched.hasMoreBefore === true && existing.messages.size > 0;
  // These fields are local live state rather than part of the session detail
  // response. Hydration must not reset them, regardless of fetched sequence or
  // whether the resident has a transcript yet: an extension can notify before
  // the first message exists.
  const localLiveState = {
    extensionNotices: existing.extensionNotices,
    extensionErrors: existing.extensionErrors,
    extensionCatalogRevision: existing.extensionCatalogRevision,
    sessionTreeRevision: existing.sessionTreeRevision,
    extensionEditor: existing.extensionEditor,
    extensionEditorOps: existing.extensionEditorOps,
    // The pre-echo marker is likewise local send state. The detail response
    // never carries it; keep it so a hydrate racing the user echo does not
    // reopen the window. The selector still self-resolves once the fetched
    // transcript contains the echoed user message.
    ...(existing.awaitingPromptEcho !== undefined
      ? { awaitingPromptEcho: existing.awaitingPromptEcho }
      : {}),
  };
  if (existing.messages.size === 0 && !preserveExisting) return { ...fetched, ...localLiveState };
  const session: PiReducerSessionState = {
    ...fetched,
    ...(preservePagedHistory && existing.hasMoreBefore !== undefined
      ? {
          hasMoreBefore: existing.hasMoreBefore,
          beforeCursor: existing.beforeCursor,
        }
      : {}),
    lifecycle: preserveExisting ? existing.lifecycle : fetched.lifecycle,
    lastSequence: Math.max(fetched.lastSequence, existing.lastSequence),
    messages: new Map(fetched.messages),
    partOrder: new Map(fetched.partOrder),
    parts: createReducerPartMap(fetched.parts),
    toolsByCallId: new Map(fetched.toolsByCallId),
    streamingMessages: new Set(
      preserveExisting ? existing.streamingMessages : fetched.streamingMessages
    ),
    queue:
      existing.queue.steering > 0 || existing.queue.followUp > 0
        ? existing.queue
        : fetched.queue,
    ...(existing.model && (preserveExisting || !fetched.model)
      ? { model: existing.model }
      : {}),
    ...(existing.thinking && (preserveExisting || !fetched.thinking)
      ? { thinking: existing.thinking }
      : {}),
    ...(preserveExistingExtensionState
      ? {
          extensionStatuses: existing.extensionStatuses,
          extensionControls: existing.extensionControls,
          extensionPanels: existing.extensionPanels,
          extensionWidgets: existing.extensionWidgets,
          extensionDialogs: existing.extensionDialogs,
          extensionTitle: existing.extensionTitle,
          ...(existing.extensionWorking ? { extensionWorking: existing.extensionWorking } : {}),
          ...(existing.extensionDraftTracked ? { extensionDraftTracked: true } : {}),
          // Live surface events are newer than any detail response.
          extensionSurfaces: existing.extensionSurfaces,
          bashExecutions: existing.bashExecutions,
        }
      : {}),
    ...localLiveState,
  };
  // A running extension command is part of the lifecycle it arrived with:
  // keeping one side's lifecycle and the other's command would show a busy
  // session as a model turn (Stop, Steer, Thinking) or an idle one as held.
  const runningCommand = preserveExisting ? existing.runningCommand : fetched.runningCommand;
  if (runningCommand) session.runningCommand = runningCommand;
  else delete session.runningCommand;
  if (preserveExisting || preservePagedHistory) {
    for (const [id, message] of existing.messages) {
      if (preserveExisting || !session.messages.has(id)) {
        aliasSyntheticUserIfPersisted(session, id, message);
      }
    }
    for (const [id, order] of existing.partOrder) {
      if (!preserveExisting && session.partOrder.has(id)) continue;
      session.partOrder.set(id, order);
      for (const partId of order) {
        const part = existing.parts.get(partId);
        if (part) session.parts.set(partId, part);
      }
    }
    for (const [callId, messageId] of existing.toolsByCallId) {
      if (preserveExisting || !session.toolsByCallId.has(callId)) {
        session.toolsByCallId.set(callId, messageId);
      }
    }
  }
  return session;
};
