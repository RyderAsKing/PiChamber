import type { ChatMessageEntry } from '../lib/turns/types';

/**
 * Skip settled sibling assistants while the live tail patches. The streaming
 * assistant is a new record object each token, so it still re-renders.
 * `renderMessage` identity is ignored for the same reason as TurnUserSlot, and
 * the membership signature covers only this message's own parts: settled
 * messages stay skipped during streaming, and a reveal change that moves this
 * message's text still re-renders it.
 */
export const assistantSlotPropsEqual = (
    previous: { message: ChatMessageEntry; membership: string },
    next: { message: ChatMessageEntry; membership: string },
): boolean => (
    previous.message === next.message && previous.membership === next.membership
);
