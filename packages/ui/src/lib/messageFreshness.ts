import type { Message } from '@/lib/chat/types';

const sessionStartTimes = new Map<string, number>();
const seenMessageIds = new Set<string>();

export const recordSessionStart = (sessionId: string): void => {
    sessionStartTimes.set(sessionId, Date.now());
};

/**
 * Whether a message is new enough to animate in. Every message is answered
 * `true` at most once: this outlives ChatViewport remounts, so switching away
 * and back would otherwise measure the same message against the old session
 * start and replay its entry animation.
 */
export const shouldAnimateMessage = (message: Message, sessionId: string): boolean => {
    if (message.role !== 'assistant' || seenMessageIds.has(message.id)) return false;
    seenMessageIds.add(message.id);
    const createdAt = message.time?.created;
    const sessionStartTime = sessionStartTimes.get(sessionId);
    return typeof createdAt === 'number' && sessionStartTime !== undefined && createdAt > sessionStartTime - 5000;
};
