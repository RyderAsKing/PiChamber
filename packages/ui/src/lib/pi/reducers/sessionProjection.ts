import type { PiMessageView, PiSessionDetailResponse, PiSessionMessagePart } from '../protocol';
import { resolveExistingSessionComposerSelection } from '../thinking';
import { toClientTimestamp } from '../server-clock';
import type { PiSession } from '../types';
import { sanitizeExtensionMessageRender } from '../message-render';
import type {
  PiProjectedMessage,
  PiProjectedSession,
  PiReducerMessage,
  PiReducerMessagePart,
  PiReducerSessionState,
} from './reducerTypes';
import { applyExtensionLiveState, applyRunState } from './liveState';
import {
  createReducerSession,
  definedFields,
  partsOf,
  resolveParentId,
  uniqueSessionMessages,
} from './reducerHelpers';

/** Failed replies with nothing to show, whose prompt a later attempt answered. */
const recoveredErrorIdsFor = (session: PiReducerSessionState, messages: PiReducerMessage[]): Set<string> => {
  const answeredPrompts = new Set<string>();
  const recoveredIds = new Set<string>();
  for (const message of [...messages].reverse()) {
    if (message.role !== 'assistant') continue;
    const parentId = resolveParentId(session, message.parentId);
    if (!parentId) continue;
    const isEmpty = !message.text && !message.thinking && !session.partOrder.get(message.id)?.length;
    if (!message.error) answeredPrompts.add(parentId);
    else if (isEmpty && answeredPrompts.has(parentId)) recoveredIds.add(message.id);
  }
  return recoveredIds;
};

/** What a projected message copies as it is; parts and parent are resolved. */
const COPIED_FIELDS = [
  'role', 'customType', 'data', 'details', 'render', 'text', 'thinking', 'streaming',
  'createdAt', 'durationMs', 'error', 'model', 'thinkingLevel', 'usage',
] as const satisfies ReadonlyArray<keyof PiReducerMessage>;

const projectMessage = (
  session: PiReducerSessionState,
  message: PiReducerMessage,
  previous?: PiProjectedMessage,
): PiProjectedMessage => {
  const parts = partsOf(session, message.id);
  const parentId = resolveParentId(session, message.parentId);
  const isUnchanged = previous
    && previous.parentId === parentId
    && COPIED_FIELDS.every((field) => previous[field] === message[field])
    && previous.parts.length === parts.length
    && previous.parts.every((part, index) => part === parts[index]);
  return isUnchanged ? previous : { ...message, parentId, parts };
};

/**
 * What the chat shows of a session. Pass the previous projection so unchanged
 * messages, and an unchanged session, keep their object identity.
 */
export const projectSession = (
  session: PiReducerSessionState,
  previous?: PiProjectedSession,
): PiProjectedSession => {
  const sourceMessages = uniqueSessionMessages(session);
  const recoveredErrorIds = recoveredErrorIdsFor(session, sourceMessages);
  const previousById = new Map(previous?.messages.map((message) => [message.id, message]));
  const messages = sourceMessages
    .filter((message) => !recoveredErrorIds.has(message.id))
    .map((message) => projectMessage(session, message, previousById.get(message.id)));

  const { sessionId, directory, lifecycle, model, thinking, queue } = session;
  if (
    previous
    && previous.sessionId === sessionId
    && previous.directory === directory
    && previous.lifecycle === lifecycle
    && previous.model === model
    && previous.thinking === thinking
    && previous.queue.steering === queue.steering
    && previous.queue.followUp === queue.followUp
    && previous.messages.length === messages.length
    && previous.messages.every((message, index) => message === messages[index])
  ) {
    return previous;
  }
  return { sessionId, directory, lifecycle, model, thinking, queue, messages };
};

const messageFromDetail = (session: PiReducerSessionState, message: PiMessageView['message']): PiReducerMessage => (
  definedFields<PiReducerMessage>({
    ...message,
    sessionId: session.sessionId,
    directory: session.directory,
    parentId: message.parentId || undefined,
    text: message.text ?? '',
    thinking: message.role === 'assistant' ? message.thinking ?? '' : '',
    streaming: false,
    render: message.role === 'extension' ? sanitizeExtensionMessageRender(message.render) : undefined,
  })
);

const partFromDetail = (
  part: PiSessionMessagePart,
  toClientTime: (timestamp?: number) => number | undefined,
): PiReducerMessagePart => {
  const { id, index } = part;
  const empty = { id, index, text: '', streaming: false };
  if (part.type === 'tool') {
    const { type, toolCallId, name, state, input, output, render, error, metadata, isError } = part;
    const tool = definedFields({
      toolCallId, name, state, input, output, render, error, metadata, isError,
      startedAt: toClientTime(part.startedAt),
      endedAt: toClientTime(part.endedAt),
    });
    return { ...empty, type, tool };
  }
  if (part.type === 'file') {
    const { type, mime, filename, url } = part;
    return { ...empty, type, file: definedFields({ mime, filename, url }) };
  }
  if (part.type === 'attachment') return { ...empty, type: part.type, attachment: part.attachment };
  return { ...empty, type: part.type, text: part.text ?? '' };
};

/** A session read or a page of its history; what a page or an older server leaves out is unknown. */
type SessionDetail = Partial<Omit<PiSessionDetailResponse, 'session'>>
  & Pick<PiSessionDetailResponse, 'lastSequence' | 'messages'>
  & { session: Partial<PiSession> & Pick<PiSession, 'id' | 'directory'> };

/** A session as the server read it, ready for the events after its `lastSequence`. */
export const hydrateSessionFromDetail = (detail: SessionDetail): PiReducerSessionState => {
  const session = createReducerSession(detail.session.id, detail.session.directory);
  session.lastSequence = detail.lastSequence;
  if (detail.readOnly) session.readOnly = definedFields({ reason: detail.readOnlyReason });
  session.hasMoreBefore = detail.hasMoreBefore === true;
  if (session.hasMoreBefore) session.beforeCursor = detail.beforeCursor;
  applyExtensionLiveState(session, detail);

  const clientNow = Date.now();
  const toClientTime = (timestamp?: number) => toClientTimestamp(timestamp, detail.serverNow, clientNow);
  for (const { message, parts } of detail.messages) {
    session.messages.set(message.id, messageFromDetail(session, message));
    session.partOrder.set(message.id, parts.map((part) => part.id));
    for (const part of parts) {
      session.parts.set(part.id, partFromDetail(part, toClientTime));
      if (part.type === 'tool') session.toolsByCallId.set(part.toolCallId, message.id);
    }
  }

  Object.assign(session, resolveExistingSessionComposerSelection({
    model: detail.session.model,
    thinking: detail.session.thinking,
    messages: session.messages.values(),
  }));
  session.extensionModelSequence = detail.session.extensionModelSequence;
  applyRunState(session, detail, { inferFromTools: true });
  return session;
};
