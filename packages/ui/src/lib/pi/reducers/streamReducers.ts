import type {
  PiEventPayloads,
  PiMessageDeltaPayload,
  PiMessageEndPayload,
  PiMessageStartPayload,
  PiToolUpdatePayload,
} from '../protocol';
import { toClientTimestamp } from '../server-clock';
import type { PiReducerMessage, PiReducerMessagePart, PiReducerSessionState } from './reducerTypes';
import {
  appendPart,
  definedFields,
  finalizeParts,
  markMutation,
  partsOf,
  replaceMessages,
  resolveAssistantMessage,
  settleMessages,
  settleThinkingParts,
  startMessage,
} from './reducerHelpers';

export const reduceLifecycle = (
  session: PiReducerSessionState,
  { state, command, attempt, next, message }: PiEventPayloads['session.lifecycle'],
): void => {
  // Only a busy frame names a running command; any other frame (a turn
  // starting, retry, idle) ends the command-only run.
  delete session.runningCommand;
  if (state === 'busy' && command !== undefined) session.runningCommand = command;
  if (state === 'retry') session.retry = definedFields({ attempt, next, message });
  if (state === 'retry' || (state === 'busy' && session.retry)) {
    session.lifecycle = 'retry';
    return;
  }
  session.lifecycle = state;
  session.retry = undefined;
  if (state !== 'busy') settleMessages(session);
};

/** Output proves the turn runs, also when a retry was waiting. */
const noteOutput = (session: PiReducerSessionState): void => {
  session.lifecycle = 'busy';
  session.retry = undefined;
};

export const reduceMessageStart = (session: PiReducerSessionState, payload: PiMessageStartPayload): void => {
  // A message start is live turn evidence even when the lifecycle frame
  // was missed or has not arrived yet. During an automatic retry it only
  // means the request started; keep the retry notice until actual output
  // arrives.
  session.lifecycle = session.retry ? 'retry' : 'busy';
  delete session.runningCommand;
  session.messages = new Map(session.messages);
  session.streamingMessages = new Set(session.streamingMessages);
  if (payload.files?.length) {
    session.parts = session.parts.fork();
    session.partOrder = new Map(session.partOrder);
  }
  startMessage(session, payload);
  if (payload.role === 'assistant') session.streamingMessages.add(payload.messageId);
  markMutation(session, payload.messageId, 'structure');
};

/** The part a delta continues. A stored reply names its parts differently than its live events do. */
const findStreamedPart = (
  session: PiReducerSessionState,
  messageId: string,
  type: 'text' | 'thinking',
  contentIndex: number,
): PiReducerMessagePart | undefined => {
  const named = [`${messageId}:${type}:${contentIndex}`, `${messageId}:${contentIndex}`, `${messageId}:${type}`]
    .map((partId) => session.parts.get(partId))
    .find((part) => part?.type === type);
  return named ?? partsOf(session, messageId).find((part) => part.type === type && part.index === contentIndex);
};

const appendDelta = (
  session: PiReducerSessionState,
  { messageId, partId, contentIndex, delta }: PiMessageDeltaPayload,
  type: 'text' | 'thinking',
): void => {
  const message = resolveAssistantMessage(session, messageId);
  if (!message) return;
  message.streaming = true;
  session.streamingMessages.add(message.id);
  session.streamingMessages.add(messageId);
  if (type === 'text') settleThinkingParts(session, message.id);
  const id = partId ?? `${message.id}:${type}`;
  const existing = session.parts.get(id) ?? findStreamedPart(session, message.id, type, contentIndex);
  if (!existing) {
    appendPart(session, message.id, { id, type, text: delta, streaming: true });
  } else if (existing.type === type) {
    const updated = { ...existing, text: existing.text + delta, streaming: true };
    session.parts.set(existing.id, updated);
    if (id !== existing.id) session.parts.set(id, updated);
  } else {
    return;
  }
  noteOutput(session);
};

export const reduceDelta = (
  session: PiReducerSessionState,
  payload: PiMessageDeltaPayload,
  type: 'text' | 'thinking',
): void => {
  session.parts = session.parts.fork();
  appendDelta(session, payload, type);
  markMutation(session, payload.messageId, 'part');
};

/** At least a visible moment, for a reply whose end does not say how long it took. */
const elapsedSince = (createdAt: number): number => Math.max(100, Date.now() - createdAt);

const finishMessage = (session: PiReducerSessionState, payload: PiMessageEndPayload): void => {
  const message = resolveAssistantMessage(session, payload.messageId);
  if (!message) return;
  const assembled = (type: 'text' | 'thinking') => partsOf(session, message.id)
    .map((part) => (part.type === type ? part.text : ''))
    .join('');
  message.text = payload.text ?? assembled('text');
  message.thinking = payload.thinking ?? assembled('thinking');
  finalizeParts(session, message.id, 'text', message.text);
  finalizeParts(session, message.id, 'thinking', message.thinking);
  if (payload.durationMs !== undefined) message.durationMs = payload.durationMs;
  else if (message.createdAt > 0) message.durationMs = elapsedSince(message.createdAt);
  if (payload.thinkingLevel) message.thinkingLevel = payload.thinkingLevel;
  if (payload.error) message.error = payload.error;
  if (payload.usage) message.usage = payload.usage;
  // `continuing` ends a text segment, not the turn: Pi will execute tool
  // calls on the same message, so it stays live across the boundary. A
  // failed reply stops streaming but keeps the turn, since Pi may retry.
  message.streaming = payload.continuing === true && !payload.error;
  for (const id of [message.id, payload.messageId]) {
    if (message.streaming) session.streamingMessages.add(id);
    else if (!payload.error) session.streamingMessages.delete(id);
  }
};

export const reduceMessageEnd = (session: PiReducerSessionState, payload: PiMessageEndPayload): void => {
  session.messages = new Map(session.messages);
  session.parts = session.parts.fork();
  session.streamingMessages = new Set(session.streamingMessages);
  finishMessage(session, payload);
  markMutation(session, payload.messageId, 'structure');
};

const updateTool = (
  session: PiReducerSessionState,
  phase: 'start' | 'update' | 'end',
  { partId, messageId, serverNow, ...call }: PiToolUpdatePayload,
): void => {
  const { toolCallId } = call;
  const message = resolveAssistantMessage(session, session.toolsByCallId.get(toolCallId) ?? messageId);
  if (!message) return;
  settleThinkingParts(session, message.id);
  if (phase !== 'end') {
    message.streaming = true;
    session.streamingMessages.add(message.id);
  }
  const part = session.parts.get(partId)
    ?? [...session.parts.values()].find((candidate) => candidate.tool?.toolCallId === toolCallId);
  if (part ? part.type !== 'tool' : phase !== 'start') return;
  const clientNow = Date.now();
  const tool = {
    ...part?.tool,
    ...definedFields({
      ...call,
      render: call.render && { ...part?.tool?.render, ...call.render },
      startedAt: toClientTimestamp(call.startedAt, serverNow, clientNow),
      endedAt: toClientTimestamp(call.endedAt, serverNow, clientNow),
    }),
  };
  if (part) {
    session.parts.set(part.id, { ...part, tool, streaming: phase === 'end' ? false : part.streaming });
  } else {
    appendPart(session, message.id, { id: partId, type: 'tool', text: '', streaming: false, tool });
    session.toolsByCallId = new Map(session.toolsByCallId).set(toolCallId, message.id);
  }
  noteOutput(session);
};

export const reduceTool = (
  session: PiReducerSessionState,
  phase: 'start' | 'update' | 'end',
  payload: PiToolUpdatePayload,
): void => {
  session.parts = session.parts.fork();
  updateTool(session, phase, payload);
  markMutation(session, payload.messageId, 'part');
};

const liveReplies = (session: PiReducerSessionState): PiReducerMessage[] => [
  ...new Set([...session.streamingMessages].flatMap((messageId) => session.messages.get(messageId) ?? [])),
];

export const reduceInterrupted = (session: PiReducerSessionState, streaming: boolean): void => {
  session.lifecycle = 'interrupted';
  session.retry = undefined;
  if (!streaming) return;
  const live = new Set(liveReplies(session));
  replaceMessages(session, (message) => (
    live.has(message) ? { ...message, streaming: false, error: { code: 'SESSION_INTERRUPTED' } } : message
  ));
  session.streamingMessages = new Set();
};

export const reduceError = (session: PiReducerSessionState, code: string, reason?: string): void => {
  session.lifecycle = 'error';
  session.retry = undefined;
  const live = liveReplies(session);
  // One failure is one error row: the newest live reply carries it.
  const failed = live.reduce<PiReducerMessage | undefined>(
    (latest, reply) => (!latest || reply.createdAt >= latest.createdAt ? reply : latest),
    undefined,
  );
  replaceMessages(session, (message) => (live.includes(message) ? {
    ...message,
    streaming: false,
    error: message === failed ? definedFields({ code, message: reason }) : undefined,
    durationMs: message.durationMs ?? (message.createdAt > 0 ? elapsedSince(message.createdAt) : undefined),
  } : message));
  session.streamingMessages = new Set();
  session.parts = session.parts.fork();
  const now = Date.now();
  for (const part of live.flatMap((reply) => partsOf(session, reply.id))) {
    const { tool } = part;
    const isRunning = tool?.state === 'running' || tool?.state === 'pending';
    if (!part.streaming && !isRunning) continue;
    session.parts.set(part.id, {
      ...part,
      streaming: false,
      ...(isRunning ? { tool: { ...tool, state: 'error', error: reason ?? tool.error, endedAt: tool.endedAt ?? now } } : {}),
    });
  }
};
