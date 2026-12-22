import type { PiReducerSessionState } from '@/lib/pi/event-reducer';

/**
 * Live assistant currently in `streamingMessages`. Stable across token
 * deltas; null once the turn settles. Chat freeze and the live-tail overlay
 * both key off this id.
 */
export const selectStreamingAssistantMessageId = (
  session: PiReducerSessionState | null | undefined,
): string | null => {
  if (!session || session.streamingMessages.size === 0) return null;
  let streamingId: string | null = null;
  for (const messageId of session.streamingMessages) {
    const message = session.messages.get(messageId);
    if (message?.role === 'assistant') {
      // A second tab can hydrate the persisted Pi entry id, then resume SSE
      // frames that address the same assistant through a synthetic live id.
      // The Map contains both keys, but rendered records keep `message.id`.
      // Return that canonical id so the live-parts overlay can match them.
      streamingId = message.id;
    }
  }
  return streamingId;
};

/**
 * True when every input of the transcript projection is reference-equal.
 * Live side state (shell output, extension status, sequence cursors) replaces
 * the session object without touching the transcript; consumers that only
 * project messages must not re-walk the session for those updates.
 */
export const hasSameTranscriptInputs = (
  previous: PiReducerSessionState,
  next: PiReducerSessionState,
): boolean => previous.sessionId === next.sessionId
  && previous.directory === next.directory
  && previous.messages === next.messages
  && previous.parts === next.parts
  && previous.partOrder === next.partOrder
  && previous.streamingMessages === next.streamingMessages
  && previous.lifecycle === next.lifecycle
  && previous.model === next.model
  && previous.thinking === next.thinking
  && previous.queue === next.queue;

/**
 * True while a plain prompt waits for the server to echo its user message.
 * Nothing has to clear the marker: the echo makes another message the latest.
 */
export const selectAwaitingPromptEcho = (
  session: PiReducerSessionState | null | undefined,
): boolean => {
  if (!session?.awaitingPromptEcho) return false;
  let latestUserMessageId: string | null = null;
  for (const message of session.messages.values()) {
    if (message.role === 'user') latestUserMessageId = message.id;
  }
  return latestUserMessageId === session.awaitingPromptEcho.baselineUserMessageId;
};

/** True when nothing the user sent changed, so arrow history can stay as it is. */
export const shouldReuseUserHistory = (
  previous: PiReducerSessionState,
  next: PiReducerSessionState,
): boolean => {
  if (previous.messages === next.messages && previous.parts === next.parts && previous.partOrder === next.partOrder) return true;
  return previous.messages.size === next.messages.size
    && next.lastMutationKind === 'part'
    && next.messages.get(next.lastMutatedMessageId ?? '')?.role !== 'user';
};

/**
 * True when `next` only changed parts of the message that is streaming.
 *
 * Relies on the mutation the reducer notes with every event, so a token does
 * not walk every historical part. A new message, a change to an earlier one,
 * and the end of the stream all return false.
 */
export const isOnlyLiveTailChanged = (
  previous: PiReducerSessionState,
  next: PiReducerSessionState,
): boolean => {
  if (previous === next) return true;
  const streamingId = selectStreamingAssistantMessageId(next);
  return streamingId !== null
    && previous.messages === next.messages
    && next.lastMutationKind === 'part'
    && next.lastMutatedMessageId === streamingId;
};
