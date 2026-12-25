// The entrance of a message the person just sent. A send is counted when it
// starts and spent on the row that shows up for it, so messages that arrive
// from history or another device stay still.

const pendingSends = new Map<string, number>();
const arrivingMessages = new Set<string>();

/** Call when a send starts, before its request. */
export const markPendingUserSendAnimation = (sessionId: string): void => {
    pendingSends.set(sessionId, (pendingSends.get(sessionId) ?? 0) + 1);
};

/** Gives messages new at the end of the list the entrance their sends asked for. */
export const claimUserSendAnimations = (sessionId: string, messageIds: readonly string[]): void => {
    for (const messageId of messageIds) {
        const pending = pendingSends.get(sessionId) ?? 0;
        if (pending === 0) return;
        if (pending === 1) pendingSends.delete(sessionId);
        else pendingSends.set(sessionId, pending - 1);
        arrivingMessages.add(messageId);
    }
};

export const hasUserSendAnimation = (messageId: string): boolean => arrivingMessages.has(messageId);

export const finishUserSendAnimation = (messageId: string): void => {
    arrivingMessages.delete(messageId);
};
