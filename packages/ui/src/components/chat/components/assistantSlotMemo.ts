import type { ChatMessageEntry } from '../lib/turns/types';

/**
 * One character per part of this message: `1` for a part the body leaves to
 * the rail, `2` for a mid-turn response Show all agent responses also shows
 * in the body (muted), `0` for anything else. A part moving between these,
 * such as an earlier reply becoming a mid-turn response or the setting
 * flipping, changes the signature, so the mounted slot re-renders.
 */
export const assistantSlotMembership = (
    message: ChatMessageEntry,
    bodyExcludedPartIds: ReadonlySet<string>,
    revealedPartIds: ReadonlySet<string> | undefined,
): string => message.parts
    .map((part, partIndex) => {
        const id = part.id ?? `${message.info.id}-part-${partIndex}-${part.type}`;
        if (bodyExcludedPartIds.has(id)) return '1';
        if (revealedPartIds?.has(id)) return '2';
        return '0';
    })
    .join('');

/**
 * Skip settled sibling assistants while the live tail patches. The streaming
 * assistant is a new record object each token, so it still re-renders.
 * `renderMessage` identity is ignored for the same reason as TurnUserSlot, and
 * the membership signature covers only this message's own parts: settled
 * messages stay skipped during streaming, and a change that moves this
 * message's text still re-renders it.
 */
export const assistantSlotPropsEqual = (
    previous: { message: ChatMessageEntry; membership: string },
    next: { message: ChatMessageEntry; membership: string },
): boolean => (
    previous.message === next.message && previous.membership === next.membership
);
