import {
  aliasSyntheticUserIfPersisted,
  createReducerPartMap,
  createReducerState,
  type PiReducerMessage,
  type PiReducerSessionState,
  uniqueSessionMessages,
} from '@/lib/pi/event-reducer';
import { PiRequestError } from '@/lib/pi/client';
import type { PiSessionLifecycleState } from '@/lib/pi/types';
import {
  initialCatalog,
  type LiveSessionLifecycle,
  type PiSessionCatalogState,
} from '@/sync/pi-session-catalog';
import {
  type PiSessionStoreState,
} from './types';

/**
 * The catalog has no `interrupted`: a session whose turn ended without a
 * final reply (a daemon crash, say) is not running, so it reads as idle. So
 * does a state only a newer server knows, rather than claiming activity.
 */
export const catalogLifecycleFromReducer = (lifecycle: PiSessionLifecycleState): LiveSessionLifecycle => (
  lifecycle === 'busy' || lifecycle === 'retry' || lifecycle === 'error' ? lifecycle : 'idle'
);

/**
 * What an event says about a session that no listing has named yet.
 * Undefined for the rest, so token deltas never make a row.
 */
export const lifecycleFromEvent = (event: { name: string; payload: unknown }): LiveSessionLifecycle | undefined => {
  switch (event.name) {
    case 'assistant.message.start': return 'busy';
    case 'session.error': return 'error';
    case 'session.lifecycle': {
      const { state } = (event.payload ?? {}) as { state?: unknown };
      return state === 'busy' || state === 'retry' || state === 'error' || state === 'idle' ? state : undefined;
    }
    default: return undefined;
  }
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

const hasCode = (...codes: string[]) => (error: unknown): error is PiRequestError => (
  error instanceof PiRequestError && codes.includes(error.code)
);

export const isInvalidSessionError = hasCode('INVALID_SESSION');
export const isSessionInUseError = hasCode('SESSION_IN_USE');
export const isSessionRuntimeConflictError = hasCode('SESSION_RUNTIME_CONFLICT');

/**
 * Refusals that concern one session and say nothing about the connection:
 * another PiChamber instance holds it, its project's sandbox cannot start, or
 * its transcript exists but cannot be read or parsed. A load that fails this
 * way fails that chat only; the runtime stays connected and the session keeps
 * its row.
 */
export const isSessionScopedRefusal = hasCode(
  'SESSION_IN_USE',
  'SANDBOX_UNAVAILABLE',
  'MALFORMED_SESSION_JSONL',
  'SESSION_JSONL_UNREADABLE',
);

export const initialSessionStoreState = (
  catalog: PiSessionCatalogState = initialCatalog()
): PiSessionStoreState => ({
  directory: null,
  selectedSessionId: null,
  reducer: createReducerState(),
  connection: 'loading',
  error: null,
  hydratedSessionIds: new Set(),
  sessionLoadErrorById: new Map(),
  focusPending: false,
  sessionsListStatus: 'idle',
  catalog,
});

/** What extensions and user commands show in a session, which events keep current. */
const extensionStateOf = (session: PiReducerSessionState) => ({
  extensionStatuses: session.extensionStatuses,
  extensionControls: session.extensionControls,
  extensionPanels: session.extensionPanels,
  extensionWidgets: session.extensionWidgets,
  extensionDialogs: session.extensionDialogs,
  extensionTitle: session.extensionTitle,
  extensionWorking: session.extensionWorking,
  extensionDraftTracked: session.extensionDraftTracked,
  extensionSurfaces: session.extensionSurfaces,
  bashExecutions: session.bashExecutions,
});

/**
 * What was paged in before the load's page; none when the two do not meet. The
 * cursor says where the page begins: its first message can be the prompt of a
 * turn that began before it.
 */
const olderPagesOf = (existing: PiReducerSessionState, { beforeCursor }: PiReducerSessionState): PiReducerMessage[] => {
  const messages = uniqueSessionMessages(existing);
  return messages.slice(0, Math.max(0, messages.findIndex(({ id }) => id === beforeCursor)));
};

/**
 * Drop the stored copy of every reply that `existing` still has under its live
 * id. Pi stores a reply when it ends, so the copy is never the older one.
 */
const dropStoredCopies = (session: PiReducerSessionState, existing: PiReducerSessionState): void => {
  const toolCallsOf = (from: PiReducerSessionState, { id }: PiReducerMessage) => (
    (from.partOrder.get(id) ?? []).flatMap((partId) => from.parts.get(partId)?.tool?.toolCallId ?? [])
  );
  const isOnlyIn = (other: PiReducerSessionState) => ({ id, role }: PiReducerMessage) => (
    role === 'assistant' && !other.messages.has(id)
  );
  // Newest first, as a short answer can repeat.
  const stored = uniqueSessionMessages(session).filter(isOnlyIn(existing)).reverse();
  for (const live of uniqueSessionMessages(existing).filter(isOnlyIn(session)).reverse()) {
    const calls = toolCallsOf(existing, live);
    const index = stored.findIndex((reply) => {
      const storedCalls = toolCallsOf(session, reply);
      if (calls.length > 0 && storedCalls.length > 0) return storedCalls.some((call) => calls.includes(call));
      return reply.text !== '' && reply.text === live.text && reply.createdAt >= live.createdAt;
    });
    if (index >= 0) session.messages.delete(stored.splice(index, 1)[0].id);
  }
};

/**
 * A loaded session, with what this client knows that the load does not. A load
 * at or past this client's position holds every message up to there, under the
 * ids Pi stored them with, so its messages replace the live copies.
 */
export const mergeHydratedSession = (
  fetched: PiReducerSessionState,
  existing: PiReducerSessionState | undefined,
  options: { localSendPending?: boolean } = {}
): PiReducerSessionState => {
  if (!existing) return fetched;
  const isRunning = (session: PiReducerSessionState) => session.lifecycle === 'busy' || session.lifecycle === 'retry';
  const existingIsNewer = existing.lastSequence > fetched.lastSequence;
  // A detail that still reports the turn running keeps the live one shown
  // here. A detail at or past the local cursor that reports it settled wins:
  // this client missed the end. A send the daemon has not yet taken keeps the
  // local turn, since the detail may predate it.
  const fetchedSettled = !isRunning(fetched)
    && fetched.streamingMessages.size === 0
    && !existingIsNewer
    && options.localSendPending !== true;
  const keepExisting = existingIsNewer || (isRunning(existing) && !fetchedSettled);
  // The detail never carries these, so loading one must not reset them. An
  // extension can notify before the first message exists.
  const localState = {
    extensionNotices: existing.extensionNotices,
    extensionErrors: existing.extensionErrors,
    sessionTreeRevision: existing.sessionTreeRevision,
    extensionEditorOps: existing.extensionEditorOps,
    awaitingPromptEcho: existing.awaitingPromptEcho,
  };
  if (existing.messages.size === 0 && !keepExisting) return { ...fetched, ...localState };

  const olderPages = fetched.hasMoreBefore === true && !existingIsNewer ? olderPagesOf(existing, fetched) : [];
  const keepPaging = existing.hasMoreBefore !== undefined
    && fetched.hasMoreBefore === true
    && (existingIsNewer ? existing.messages.size > 0 : olderPages.length > 0);
  // A running extension command belongs to the lifecycle it came with. Mixed,
  // a busy session would read as a model turn (Stop, Steer, Thinking), or an
  // idle one as held.
  const { lifecycle, runningCommand } = keepExisting ? existing : fetched;
  const session: PiReducerSessionState = {
    ...fetched,
    ...(keepPaging
      ? { hasMoreBefore: existing.hasMoreBefore, beforeCursor: existing.beforeCursor }
      : {}),
    lifecycle,
    runningCommand,
    // A retry that ended here must not come back with an older read.
    retry: (existingIsNewer ? existing : fetched).retry,
    lastSequence: Math.max(fetched.lastSequence, existing.lastSequence),
    messages: new Map(fetched.messages),
    partOrder: new Map(fetched.partOrder),
    parts: createReducerPartMap(fetched.parts),
    toolsByCallId: new Map(fetched.toolsByCallId),
    streamingMessages: new Set((existingIsNewer ? existing : fetched).streamingMessages),
    queue: existing.queue.steering > 0 || existing.queue.followUp > 0 ? existing.queue : fetched.queue,
    model: (keepExisting && existing.model) || fetched.model || existing.model,
    thinking: (keepExisting && existing.thinking) || fetched.thinking || existing.thinking,
    ...(existingIsNewer ? extensionStateOf(existing) : {}),
    ...localState,
  };
  if (existingIsNewer) dropStoredCopies(session, existing);
  const kept = existingIsNewer ? existing.messages : new Map(olderPages.map((message) => [message.id, message]));
  for (const [id, message] of kept) {
    aliasSyntheticUserIfPersisted(session, id, message);
    const order = existing.partOrder.get(id);
    if (!order) continue;
    session.partOrder.set(id, order);
    for (const partId of order) {
      const part = existing.parts.get(partId);
      if (part) session.parts.set(partId, part);
    }
  }
  for (const [callId, messageId] of existing.toolsByCallId) {
    if (kept.has(messageId)) session.toolsByCallId.set(callId, messageId);
  }
  return session;
};
