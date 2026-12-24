/**
 * Applies the event stream to what the browser knows about each session.
 *
 * - An event at or below the last accepted sequence is ignored, so a client
 *   that reconnects can be sent events it already has.
 * - Text and thinking deltas are appended to their part; the daemon sends
 *   every character once. The message end then writes the canonical text over
 *   what was assembled. A thinking part settles as soon as an answer or a
 *   tool follows it, so its row can collapse right then.
 *
 * Plain functions without a store: first attach, reconnect, and the live
 * stream all use them. The store lives in `packages/ui/src/sync/pi-session/`.
 */

import type { PiEventPayloads, PiSessionEvent } from './protocol';
import { sanitizeExtensionMessageRender } from './message-render';
import type { PiReducerSessionState, PiReducerState } from './reducers/reducerTypes';
import { addExtensionRow, createReducerSession } from './reducers/reducerHelpers';
import {
  reduceDelta,
  reduceError,
  reduceInterrupted,
  reduceLifecycle,
  reduceMessageEnd,
  reduceMessageStart,
  reduceTool,
} from './reducers/streamReducers';
import {
  reduceExtensionControl,
  reduceExtensionDialog,
  reduceExtensionDialogDismiss,
  reduceExtensionEditor,
  reduceExtensionError,
  reduceExtensionNotify,
  reduceExtensionPanel,
  reduceExtensionStatus,
  reduceExtensionWidget,
  reduceExtensionWorking,
} from './reducers/extensionReducers';
import {
  reduceExtensionSurface,
  reduceExtensionSurfaceDismiss,
  reduceExtensionSurfaceFrame,
} from './reducers/customSurfaceReducers';
import { reduceBash, reduceBashOutput, reduceBashRecorded } from './reducers/bashReducers';
import { applyExtensionLiveState, applyRunState } from './reducers/liveState';

export type {
  PiProjectedMessage,
  PiProjectedMessagePart,
  PiProjectedSession,
  PiReducerMessage,
  PiReducerMessagePart,
  PiReducerPartMap,
  PiReducerSessionState,
  PiReducerState,
} from './reducers/reducerTypes';
export { createReducerPartMap, createReducerState } from './reducers/reducerTypes';
export { aliasSyntheticUserIfPersisted, createReducerSession, uniqueSessionMessages } from './reducers/reducerHelpers';
export { dismissExtensionDialog } from './reducers/extensionReducers';
export { dropExtensionSurface } from './reducers/customSurfaceReducers';
export { hydrateSessionFromDetail, projectSession } from './reducers/sessionProjection';

const reduceSnapshot = (
  session: PiReducerSessionState,
  { snapshot }: PiEventPayloads['session.snapshot'],
): void => {
  session.lifecycle = snapshot.lifecycle ?? (snapshot.isStreaming ? 'busy' : 'idle');
  if (snapshot.model) session.model = snapshot.model;
  if (snapshot.thinking) session.thinking = snapshot.thinking;
  // A choice an extension made while this client was away (reconnect).
  if (snapshot.extensionModelSequence !== undefined) session.extensionModelSequence = snapshot.extensionModelSequence;
  if (snapshot.queue) session.queue = snapshot.queue;
  applyExtensionLiveState(session, snapshot);
  applyRunState(session, { ...snapshot, lifecycle: session.lifecycle });
};

/**
 * Whether an event only moves the cursor: an open request is for the device,
 * the archive lives in the catalog, and a notice may arrive again after a
 * resync.
 */
const leavesSessionAsItIs = (session: PiReducerSessionState | undefined, event: PiSessionEvent): boolean => (
  event.name === 'session.openUrl'
  || event.name === 'session.archive'
  || (event.name === 'extension.notify'
    && Boolean(event.payload.id)
    && session?.extensionNotices.some((notice) => notice.id === event.payload.id) === true)
);

/** Change `session`, a copy the caller owns, by one event. */
const reduceEvent = (session: PiReducerSessionState, event: PiSessionEvent): void => {
  switch (event.name) {
    case 'session.snapshot': return reduceSnapshot(session, event.payload);
    case 'session.lifecycle': return reduceLifecycle(session, event.payload);
    case 'session.queue': session.queue = event.payload; return;
    case 'session.model':
      session.model = event.payload.model;
      if (event.payload.source === 'extension') session.extensionModelSequence = event.sequence;
      return;
    case 'session.thinking': session.thinking = event.payload.thinking; return;
    case 'session.compaction': session.compaction = event.payload; return;
    case 'session.tree.updated': session.sessionTreeRevision = (session.sessionTreeRevision ?? 0) + 1; return;
    case 'session.error': return reduceError(session, event.payload.code, event.payload.message);
    case 'session.interrupted': return reduceInterrupted(session, event.payload.streaming);

    case 'assistant.message.start': return reduceMessageStart(session, event.payload);
    case 'assistant.message.delta': return reduceDelta(session, event.payload, 'text');
    case 'assistant.thinking.delta': return reduceDelta(session, event.payload, 'thinking');
    case 'assistant.message.end': return reduceMessageEnd(session, event.payload);
    case 'session.tool.start': return reduceTool(session, 'start', event.payload);
    case 'session.tool.update': return reduceTool(session, 'update', event.payload);
    case 'session.tool.end': return reduceTool(session, 'end', event.payload);

    case 'session.bash': return reduceBash(session, event.payload.bash);
    case 'session.bash.output': return reduceBashOutput(session, event.payload);
    case 'session.bash.recorded': return reduceBashRecorded(session, event.payload);

    case 'extension.entry': return addExtensionRow(session, event.payload);
    case 'extension.message':
      return addExtensionRow(session, { ...event.payload, render: sanitizeExtensionMessageRender(event.payload.render) });
    case 'extension.notify': return reduceExtensionNotify(session, event.payload);
    case 'extension.editor': return reduceExtensionEditor(session, event.payload, event.sequence);
    case 'extension.editor.track': session.extensionDraftTracked = event.payload.enabled || undefined; return;
    case 'extension.title': session.extensionTitle = event.payload.title; return;
    case 'extension.status': return reduceExtensionStatus(session, event.payload);
    case 'extension.control': return reduceExtensionControl(session, event.payload);
    case 'extension.panel': return reduceExtensionPanel(session, event.payload);
    case 'extension.widget': return reduceExtensionWidget(session, event.payload);
    case 'extension.dialog': return reduceExtensionDialog(session, event.payload);
    case 'extension.dialog.dismiss': return reduceExtensionDialogDismiss(session, event.payload.requestId);
    case 'extension.working': return reduceExtensionWorking(session, event.payload);
    case 'extension.custom': return reduceExtensionSurface(session, event.payload);
    case 'extension.custom.frame': return reduceExtensionSurfaceFrame(session, event.payload);
    case 'extension.custom.dismiss': return reduceExtensionSurfaceDismiss(session, event.payload.surfaceId);
    case 'extension.error': return reduceExtensionError(session, event.payload);
    // The rest (title, pending input, extension catalog) is for the session
    // store; a session it names is known from here on.
  }
};

/**
 * Apply a single event. `didApply` is `false` when it changed nothing and the
 * cursor stays: an old sequence, or a move notice, for which the store reads
 * the session again.
 */
export const applyPiEvent = (
  state: PiReducerState,
  event: PiSessionEvent,
): { state: PiReducerState; didApply: boolean } => {
  const { sessionId, sequence } = event;
  if (event.name === 'session.moved' || sequence <= (state.lastSequence.get(sessionId) ?? -1)) {
    return { state, didApply: false };
  }
  const lastSequence = new Map(state.lastSequence).set(sessionId, sequence);
  const current = state.bySession.get(sessionId);
  if (leavesSessionAsItIs(current, event)) return { state: { ...state, lastSequence }, didApply: true };

  const bySession = new Map(state.bySession);
  if (event.name === 'session.deleted') {
    // The cursor stays, so a late older event cannot bring the session back.
    bySession.delete(sessionId);
  } else {
    const session = { ...(current ?? createReducerSession(sessionId, event.directory)), lastSequence: sequence };
    reduceEvent(session, event);
    bySession.set(sessionId, session);
  }
  return { state: { bySession, lastSequence }, didApply: true };
};
