import { isHiddenUserMessage } from '../../message/hiddenUserMessage';
import { EXTENSION_NOTICE_CUSTOM_TYPE } from './applyExtensionNoticeOverlay';
import { projectTurnActivity } from './projectTurnActivity';
import type { ChatMessageEntry, TurnProjectionResult, TurnRecord } from './types';
import { EMPTY_TURN_NOTICES } from './types';

const isNoticeEntry = ({ info }: ChatMessageEntry): boolean =>
    info.role === 'extension' && info.customType === EXTENSION_NOTICE_CUSTOM_TYPE;

const areSameEntries = (left: readonly ChatMessageEntry[], right: readonly ChatMessageEntry[]): boolean =>
    left.length === right.length && left.every((entry, index) => entry === right[index]);

const elapsed = (startedAt: number | undefined, completedAt: number | undefined): number | undefined =>
    startedAt !== undefined && completedAt !== undefined && completedAt >= startedAt
        ? completedAt - startedAt
        : undefined;

/** The turn with these replies, and everything that is read from them. */
export const withAssistantMessages = (
    turn: Pick<TurnRecord, 'turnId' | 'userMessage' | 'isSteering' | 'notices'>,
    assistantMessages: ChatMessageEntry[],
    revealAll = false,
): TurnRecord => {
    const startedAt = turn.userMessage.info.time?.created;
    const completions = assistantMessages.flatMap(({ info }) => info.time?.completed ?? []);
    const completedAt = completions.length > 0 ? Math.max(...completions) : undefined;
    return {
        turnId: turn.turnId,
        userMessage: turn.userMessage,
        isSteering: turn.isSteering,
        notices: turn.notices,
        assistantMessages,
        ...projectTurnActivity(assistantMessages, revealAll),
        isStreaming: completions.length < assistantMessages.length,
        wasSteered: false,
        startedAt,
        completedAt,
        durationMs: elapsed(startedAt, completedAt),
    };
};

/** A user message sent while a reply was unfinished ends that reply's turn. */
const applySteeringBoundaries = (turns: TurnRecord[]): TurnRecord[] => {
    let next = turns;
    for (let index = 1; index < turns.length; index += 1) {
        const previous = next[index - 1];
        const completedAt = next[index].startedAt;
        if (!previous.isStreaming || completedAt === undefined) continue;

        if (next === turns) next = [...turns];
        next[index - 1] = {
            ...previous,
            isStreaming: false,
            wasSteered: true,
            completedAt,
            durationMs: elapsed(previous.startedAt, completedAt),
        };
        next[index] = { ...next[index], isSteering: true };
    }
    return next;
};

/**
 * In-turn notice placement: a notice belongs to the turn whose user message
 * most recently precedes it, only while that turn is still running
 * (`completedAt === undefined || notice.created <= turn.completedAt`).
 * Later notices, and notices before the first turn, stay ungrouped.
 * Turns whose notices did not change keep their identity.
 */
const attachTurnNotices = (
    turns: TurnRecord[],
    messages: ChatMessageEntry[],
    turnIdByUserMessageId: Map<string, string>,
): TurnRecord[] => {
    const turnById = new Map(turns.map((turn) => [turn.turnId, turn]));
    const noticesByTurnId = new Map<string, ChatMessageEntry[]>();
    let running: TurnRecord | undefined;
    messages.forEach((message) => {
        if (message.info.role === 'user') {
            running = turnById.get(turnIdByUserMessageId.get(message.info.id) ?? '');
        } else if (running && isNoticeEntry(message)) {
            const created = message.info.time?.created ?? Infinity;
            if (running.completedAt !== undefined && created > running.completedAt) return;
            const notices = noticesByTurnId.get(running.turnId);
            if (notices) notices.push(message);
            else noticesByTurnId.set(running.turnId, [message]);
        }
    });

    let changed = false;
    const next = turns.map((turn) => {
        const notices = noticesByTurnId.get(turn.turnId) ?? EMPTY_TURN_NOTICES;
        if (areSameEntries(turn.notices, notices)) return turn;
        changed = true;
        return { ...turn, notices };
    });
    return changed ? next : turns;
};

/**
 * Groups a session's messages into turns: a user message, the replies whose
 * `parentID` names it, and the notices that arrived while it ran. A user
 * message with nothing to show continues the turn before it.
 *
 * Pass the previous projection (made with the same `revealAll`) so turns that
 * did not change, and the whole array when none did, keep their identity.
 */
export const projectTurnRecords = (
    messages: ChatMessageEntry[],
    { previousProjection, revealAll = false }: {
        previousProjection?: TurnProjectionResult | null;
        revealAll?: boolean;
    } = {},
): TurnProjectionResult => {
    const opened: Array<{ userMessage: ChatMessageEntry; assistantMessages: ChatMessageEntry[] }> = [];
    const turnByUserMessageId = new Map<string, (typeof opened)[number]>();
    messages.forEach((message) => {
        if (message.info.role !== 'user') return;
        const last = opened.at(-1);
        const continues = last && isHiddenUserMessage(message);
        const turn = continues ? last : { userMessage: message, assistantMessages: [] };
        if (!continues) opened.push(turn);
        turnByUserMessageId.set(message.info.id, turn);
    });
    messages.forEach((message) => {
        if (message.info.role !== 'assistant') return;
        turnByUserMessageId.get(String(message.info.parentID))?.assistantMessages.push(message);
    });

    const previousTurns = previousProjection?.turns ?? [];
    let turns = opened.map(({ userMessage, assistantMessages }) => {
        const turnId = userMessage.info.id;
        const previous = previousProjection?.turnById.get(turnId);
        if (
            previous?.userMessage === userMessage
            && areSameEntries(previous.assistantMessages, assistantMessages)
        ) {
            return previous;
        }
        return withAssistantMessages(
            { turnId, userMessage, isSteering: false, notices: EMPTY_TURN_NOTICES },
            assistantMessages,
            revealAll,
        );
    });
    if (turns.length === previousTurns.length && turns.every((turn, index) => turn === previousTurns[index])) {
        turns = previousTurns;
    }

    const messageToTurnId = new Map(
        [...turnByUserMessageId].map(([id, { userMessage }]) => [id, userMessage.info.id]),
    );
    turns = attachTurnNotices(applySteeringBoundaries(turns), messages, messageToTurnId);
    for (const { turnId, assistantMessages, notices } of turns) {
        for (const { info } of assistantMessages) messageToTurnId.set(info.id, turnId);
        for (const { info } of notices) messageToTurnId.set(info.id, turnId);
    }

    return {
        turns,
        turnById: new Map(turns.map((turn) => [turn.turnId, turn])),
        messageToTurnId,
        lastTurnId: turns.at(-1)?.turnId ?? null,
        // A reply whose user message is not loaded has no place to show, so it
        // is left out here as well.
        ungroupedMessageIds: new Set(messages.flatMap(({ info }) => (
            info.role === 'assistant' || messageToTurnId.has(info.id) ? [] : info.id
        ))),
    };
};
