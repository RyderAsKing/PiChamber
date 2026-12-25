import type { PiSessionLiveState } from '../protocol';
import { applyBashSnapshot } from './bashReducers';
import { surfacesFromSnapshot } from './customSurfaceReducers';
import { extensionPanelsFromSnapshot, widgetOf } from './extensionReducers';
import { lastReplyOf, settleMessages } from './reducerHelpers';
import type { PiReducerSessionState } from './reducerTypes';

/**
 * Take over what the server says an extension shows and which commands run,
 * from a snapshot or a session read. A list is the whole set: an entry the
 * client has and the server left out was answered, closed, or cleared.
 */
export const applyExtensionLiveState = (
  session: PiReducerSessionState,
  live: Partial<PiSessionLiveState>,
): void => {
  session.compaction = live.compaction;
  if (live.extensionStatuses) session.extensionStatuses = new Map(live.extensionStatuses.map(({ key, text }) => [key, text]));
  if (live.extensionControls) session.extensionControls = new Map(live.extensionControls.map((control) => [control.id, control]));
  if (live.extensionPanels) session.extensionPanels = extensionPanelsFromSnapshot(live.extensionPanels);
  if (live.extensionWidgets) session.extensionWidgets = new Map(live.extensionWidgets.map((widget) => [widget.key, widgetOf(widget)]));
  if (live.extensionDialogs) {
    session.extensionDialogs = live.extensionDialogs.filter((dialog) => (
      typeof dialog.requestId === 'string' && typeof dialog.method === 'string' && typeof dialog.title === 'string'
    ));
  }
  session.extensionTitle = live.extensionTitle;
  session.extensionWorking = live.extensionWorking;
  session.extensionDraftTracked = live.extensionDraftTracked || undefined;
  session.extensionSurfaces = surfacesFromSnapshot(live.extensionSurfaces);
  applyBashSnapshot(session, live.bashExecutions);
};

/**
 * Take over whether a turn runs, and mark its reply live. A session read
 * from disk has no lifecycle of its own yet, so there a running tool also
 * counts as a running turn (`inferFromTools`).
 */
export const applyRunState = (
  session: PiReducerSessionState,
  { lifecycle, isStreaming, command, retry }: Partial<PiSessionLiveState>,
  { inferFromTools = false } = {},
): void => {
  delete session.runningCommand;
  const runningTools = [...session.parts.values()]
    .filter(({ tool }) => tool?.state === 'running' || tool?.state === 'pending');
  const toolOwners = runningTools.flatMap(({ tool }) => session.toolsByCallId.get(tool!.toolCallId) ?? []);
  const isCommand = lifecycle === 'busy' && command !== undefined && isStreaming !== true;
  const isTurn = !isCommand && (
    isStreaming === true || lifecycle === 'busy' || lifecycle === 'retry' || (inferFromTools && toolOwners.length > 0)
  );
  session.retry = isTurn && lifecycle === 'retry' ? retry : undefined;
  if (!isTurn) {
    if (isCommand) {
      session.lifecycle = 'busy';
      session.runningCommand = command;
    }
    settleMessages(session);
    return;
  }

  session.lifecycle = lifecycle === 'retry' ? 'retry' : 'busy';
  session.streamingMessages = new Set(session.streamingMessages);
  for (const part of runningTools) session.parts.set(part.id, { ...part, streaming: true });
  const reply = session.messages.get(toolOwners.at(-1) ?? lastReplyOf(session)?.id ?? '');
  if (reply?.role !== 'assistant') return;
  session.messages.set(reply.id, { ...reply, streaming: true });
  session.streamingMessages.add(reply.id);
};
