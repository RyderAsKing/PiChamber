import type { ChatMessageEntry, TurnRecord } from './turns/types';

/**
 * One row per message id: the first occurrence keeps its place, and the last
 * one gives the value, because prepended history can overlap newer live data.
 */
export const dedupeMessagesById = (messages: ChatMessageEntry[]): ChatMessageEntry[] => {
  const latestById = new Map(messages.map((message) => [message.info.id, message]));
  return latestById.size === messages.length ? messages : [...latestById.values()];
};

export const isSessionRetryMessage = (message: ChatMessageEntry): boolean =>
  message.info.error?.name === 'SessionRetry';

export const turnContainsMessageId = (
  turn: TurnRecord,
  messageId: string | null | undefined,
): boolean => {
  if (!messageId) {
    return false;
  }

  if (turn.userMessage.info.id === messageId) {
    return true;
  }

  return turn.assistantMessages.some((assistant) => assistant.info.id === messageId);
};
