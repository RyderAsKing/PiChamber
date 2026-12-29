import type { PiMessageStartPayload } from '../protocol';
import {
  createReducerPartMap,
  type PiReducerMessage,
  type PiReducerMessagePart,
  type PiReducerSessionState,
  type PiReducerState,
} from './reducerTypes';
import type { PiSessionId } from '../types';

/** The fields that have a value, for a merge where a missing one must not hide an earlier one. */
export const definedFields = <T extends object>(fields: T): T => (
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T
);

const findLast = <T>(list: readonly T[], matches: (entry: T) => boolean): T | undefined => {
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (matches(list[index])) return list[index];
  }
  return undefined;
};

/** The newest reply, for a turn whose live message is not known by id. */
export const lastReplyOf = (session: PiReducerSessionState): PiReducerMessage | undefined => (
  findLast(uniqueSessionMessages(session), (message) => message.role === 'assistant')
);

let extensionFeedCounter = 0;
export const nextExtensionFeedId = (): string => `ext-${Date.now().toString(36)}-${(extensionFeedCounter += 1)}`;

/** Note what an event changed, so readers can skip the history. */
export const markMutation = (
  session: PiReducerSessionState,
  messageId: string,
  kind: 'part' | 'structure',
): void => {
  session.lastMutatedMessageId = session.messages.get(messageId)?.id ?? messageId;
  session.lastMutationKind = kind;
};

/** A session nothing is known about yet. */
export const createReducerSession = (sessionId: PiSessionId, directory: string): PiReducerSessionState => ({
  sessionId,
  directory,
  lastSequence: -1,
  lifecycle: 'idle',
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
});

/** The state with one session replaced, for a change no event brought. */
export const withSession = (state: PiReducerState, session: PiReducerSessionState): PiReducerState => ({
  bySession: new Map(state.bySession).set(session.sessionId, session),
  lastSequence: state.lastSequence,
});

/** Change messages, each under every id it is known by. */
export const replaceMessages = (
  session: PiReducerSessionState,
  replace: (message: PiReducerMessage) => PiReducerMessage,
): void => {
  const replaced = new Map<PiReducerMessage, PiReducerMessage>();
  const messages = new Map<string, PiReducerMessage>();
  for (const [id, message] of session.messages) {
    if (!replaced.has(message)) replaced.set(message, replace(message));
    messages.set(id, replaced.get(message)!);
  }
  session.messages = messages;
};

/** The turn is over: no reply is live any more. */
export const settleMessages = (session: PiReducerSessionState): void => {
  session.streamingMessages = new Set();
  replaceMessages(session, (message) => (message.streaming ? { ...message, streaming: false } : message));
};

/** Add a row an extension wrote. */
export const addExtensionRow = (
  session: PiReducerSessionState,
  row: Pick<PiReducerMessage, 'id' | 'createdAt' | 'customType' | 'data' | 'details' | 'render'> & { text?: string },
): void => {
  if (!row.customType) return;
  session.messages = new Map(session.messages);
  session.messages.set(row.id, definedFields<PiReducerMessage>({
    id: row.id,
    sessionId: session.sessionId,
    directory: session.directory,
    role: 'extension',
    customType: row.customType,
    data: row.data,
    details: row.details,
    render: row.render,
    createdAt: row.createdAt,
    text: row.text ?? '',
    thinking: '',
    streaming: false,
  }));
  markMutation(session, row.id, 'structure');
};

interface OrderedMessages {
  size: number;
  list: PiReducerMessage[];
}

const orderedMessagesByMap = new WeakMap<Map<string, PiReducerMessage>, OrderedMessages>();

// Reducers replace a message under its existing key in a map they already own
// (for example, hydration marking the in-flight assistant streaming), which
// leaves the size unchanged. Reuse the ordered list only while every entry is
// still the map's current value; a stale entry would project a running turn
// as completed.
const isCurrentOrder = ({ size, list }: OrderedMessages, messages: Map<string, PiReducerMessage>): boolean => (
  size === messages.size && list.every((message) => messages.get(message.id) === message)
);

/** Every message once, oldest first, also when a live and a stored id name the same one. */
export const uniqueSessionMessages = (session: PiReducerSessionState): PiReducerMessage[] => {
  const { messages } = session;
  const cached = orderedMessagesByMap.get(messages);
  if (cached && isCurrentOrder(cached, messages)) return cached.list;

  const seen = new Set<string>();
  const list: PiReducerMessage[] = [];
  for (const message of messages.values()) {
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    list.push(message);
  }
  if (list.some((message, index) => index > 0 && message.createdAt < list[index - 1].createdAt)) {
    list.sort((left, right) => left.createdAt - right.createdAt);
  }
  orderedMessagesByMap.set(messages, { size: messages.size, list });
  return list;
};

// ---------------------------------------------------------------------------
// Live ids
//
// Live events name a message before Pi has stored it. Once a read brought the
// stored one, the live id must lead to that same message instead of adding a
// second copy.
// ---------------------------------------------------------------------------

const isLiveUserMessageId = (messageId: string, sessionId: string): boolean => (
  messageId.startsWith(`user-${sessionId}-`)
);

/** Stored and live copies of one prompt are created this close together. */
const SAME_PROMPT_WINDOW_MS = 250;

const findStoredPrompt = (
  session: PiReducerSessionState,
  text: string,
  createdAt: number,
): PiReducerMessage | undefined => {
  if (!text) return undefined;
  const distance = (message: PiReducerMessage) => Math.abs(message.createdAt - createdAt);
  let closest: PiReducerMessage | undefined;
  for (const candidate of uniqueSessionMessages(session)) {
    if (candidate.role !== 'user' || candidate.text !== text || isLiveUserMessageId(candidate.id, session.sessionId)) continue;
    if (distance(candidate) > SAME_PROMPT_WINDOW_MS) continue;
    if (!closest || distance(candidate) < distance(closest)) closest = candidate;
  }
  return closest;
};

/** Store `message` under `key`, or the stored prompt it is the live copy of. */
export const aliasSyntheticUserIfPersisted = (
  session: PiReducerSessionState,
  key: string,
  message: PiReducerMessage,
): void => {
  const stored = message.role === 'user' && isLiveUserMessageId(key, session.sessionId)
    ? findStoredPrompt(session, message.text, message.createdAt)
    : undefined;
  session.messages.set(key, stored ?? message);
};

const lastPromptId = (session: PiReducerSessionState): string | undefined => (
  findLast(uniqueSessionMessages(session), (message) => message.role === 'user')?.id
);

export const resolveParentId = (session: PiReducerSessionState, parentId?: string | null): string | undefined => {
  if (!parentId) return undefined;
  const known = session.messages.get(parentId)?.id;
  if (known) return known;
  if (!isLiveUserMessageId(parentId, session.sessionId)) return parentId;
  return lastPromptId(session) ?? parentId;
};

/**
 * The reply an event names. An id nobody has seen belongs to the reply still
 * running, or else to a reply that ends the transcript.
 */
export const resolveAssistantMessage = (
  session: PiReducerSessionState,
  messageId: string,
): PiReducerMessage | undefined => {
  const direct = session.messages.get(messageId);
  if (direct?.role === 'assistant') return direct;
  const messages = uniqueSessionMessages(session);
  const last = messages.at(-1);
  const reply = findLast(messages, (message) => (
    message.role === 'assistant' && (message.streaming || message.durationMs === undefined)
  )) ?? (last?.role === 'assistant' ? last : undefined);
  if (!reply) return undefined;
  session.messages.set(messageId, reply);
  const order = session.partOrder.get(reply.id);
  if (order && !session.partOrder.has(messageId)) session.partOrder.set(messageId, order);
  return reply;
};

// ---------------------------------------------------------------------------
// Messages and their parts
// ---------------------------------------------------------------------------

/** Add the message an event starts, unless it is already there. */
export const startMessage = (session: PiReducerSessionState, payload: PiMessageStartPayload): void => {
  const { messageId, role, files } = payload;
  if (session.messages.has(messageId)) return;
  const message = definedFields<PiReducerMessage>({
    id: messageId,
    sessionId: session.sessionId,
    directory: session.directory,
    role,
    // A run that an extension starts has no prompt of its own. Its replies
    // belong to the last one, as in the stored transcript.
    parentId: resolveParentId(session, payload.parentId) ?? (role === 'assistant' ? lastPromptId(session) : undefined),
    createdAt: payload.startedAt,
    text: role === 'user' ? payload.text ?? '' : '',
    thinking: '',
    streaming: role === 'assistant',
    model: payload.model,
    thinkingLevel: payload.thinkingLevel,
  });
  aliasSyntheticUserIfPersisted(session, messageId, message);
  if (session.messages.get(messageId) !== message || !files?.length) return;
  session.partOrder.set(messageId, files.map((file) => file.id));
  for (const { id, index, mime, filename, url } of files) {
    session.parts.set(id, { id, index, type: 'file', text: '', streaming: false, file: definedFields({ mime, filename, url }) });
  }
};

/** Add a part at the end of a message. */
export const appendPart = (
  session: PiReducerSessionState,
  messageId: string,
  part: Omit<PiReducerMessagePart, 'index'>,
): void => {
  const order = session.partOrder.get(messageId) ?? [];
  session.parts.set(part.id, { ...part, index: order.length });
  if (!order.includes(part.id)) session.partOrder = new Map(session.partOrder).set(messageId, [...order, part.id]);
};

export const partsOf = (session: PiReducerSessionState, messageId: string): PiReducerMessagePart[] => (
  (session.partOrder.get(messageId) ?? []).flatMap((partId) => session.parts.get(partId) ?? [])
);

/** Give a reply its final text or thinking. */
export const finalizeParts = (
  session: PiReducerSessionState,
  messageId: string,
  type: 'text' | 'thinking',
  final: string,
): void => {
  const parts = partsOf(session, messageId).filter((part) => part.type === type);
  if (parts.length === 0) {
    if (final) appendPart(session, messageId, { id: `${messageId}:${type}`, type, text: final, streaming: false });
    return;
  }
  // A reply can alternate thinking and text. When the blocks already add up
  // to the final text, each keeps its place; only a mismatch is folded into
  // the first one.
  const addsUp = parts.map((part) => part.text).join('') === final;
  parts.forEach((part, index) => {
    const text = addsUp ? part.text : index === 0 ? final : '';
    session.parts.set(part.id, { ...part, text, streaming: false });
  });
};

/** Thinking is over as soon as an answer or a tool follows it. */
export const settleThinkingParts = (session: PiReducerSessionState, messageId: string): void => {
  for (const part of partsOf(session, messageId)) {
    if (part.type === 'thinking' && part.streaming) session.parts.set(part.id, { ...part, streaming: false });
  }
};
