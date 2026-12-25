import type { ChatMessageEntry } from './turns/types';

/**
 * One row per message id: the first occurrence keeps its place, and the last
 * one gives the value, because prepended history can overlap newer live data.
 */
export const dedupeMessagesById = (messages: ChatMessageEntry[]): ChatMessageEntry[] => {
  const latestById = new Map(messages.map((message) => [message.info.id, message]));
  return latestById.size === messages.length ? messages : [...latestById.values()];
};
