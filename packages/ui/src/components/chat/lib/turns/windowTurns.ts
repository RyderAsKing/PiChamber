import type { ChatMessageEntry } from './types';

export interface TurnWindowModel {
    turnIds: string[];
    turnIndexById: Map<string, number>;
    messageToTurnIndex: Map<string, number>;
}

const hasSamePlace = (left: ChatMessageEntry, right: ChatMessageEntry): boolean =>
    left === right || (
        left.info.id === right.info.id
        && left.info.role === right.info.role
        && left.info.parentID === right.info.parentID
    );

/** True when a model of `previous` also describes `next`, as while a reply streams. */
export const canReuseTurnWindowModel = (previous: ChatMessageEntry[], next: ChatMessageEntry[]): boolean =>
    previous.length === next.length
    && previous.every((message, index) => hasSamePlace(message, next[index]));

/**
 * Which turn each message belongs to. A reply belongs to the user message its
 * `parentID` names, and to no turn without one; anything else to the user
 * message before it.
 */
export const buildTurnWindowModel = (messages: ChatMessageEntry[]): TurnWindowModel => {
    const turnIds: string[] = [];
    const turnIndexById = new Map<string, number>();
    const messageToTurnIndex = new Map<string, number>();

    messages.forEach(({ info }) => {
        if (info.role === 'user') {
            turnIndexById.set(info.id, turnIds.length);
            turnIds.push(info.id);
        }
        const turnIndex = info.role === 'assistant'
            ? turnIndexById.get(String(info.parentID))
            : turnIds.length - 1;
        if (turnIndex !== undefined && turnIndex >= 0) messageToTurnIndex.set(info.id, turnIndex);
    });

    return { turnIds, turnIndexById, messageToTurnIndex };
};
