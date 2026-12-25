import type { Part } from '@/lib/chat/types';
import { withAssistantMessages } from './projectTurnRecords';
import type { ChatMessageEntry, RenderEntry, TurnRecord } from './types';

const NO_ENTRIES: RenderEntry[] = [];

/**
 * The rows before and after the last turn, which is drawn on its own because
 * it can be live. Extension rows keep their place among the messages, so the
 * ones that follow the last turn's prompt go after that turn.
 */
export const buildRenderEntries = ({ earlierTurns, lastTurnId, messages, ungroupedMessageIds }: {
    earlierTurns: TurnRecord[];
    lastTurnId: string | undefined;
    /** Read only when some messages belong to no turn. */
    messages: ChatMessageEntry[];
    ungroupedMessageIds: ReadonlySet<string>;
}): { before: RenderEntry[]; after: RenderEntry[] } => {
    const turnEntry = (turn: TurnRecord): RenderEntry => ({ kind: 'turn', key: `turn:${turn.turnId}`, turn });
    if (ungroupedMessageIds.size === 0) {
        return { before: earlierTurns.map(turnEntry), after: NO_ENTRIES };
    }

    const turnById = new Map(earlierTurns.map((turn) => [turn.turnId, turn]));
    const before: RenderEntry[] = [];
    const after: RenderEntry[] = [];
    let rows = before;
    for (const message of messages) {
        const { id } = message.info;
        const turn = turnById.get(id);
        if (id === lastTurnId) rows = after;
        else if (turn) rows.push(turnEntry(turn));
        else if (ungroupedMessageIds.has(id)) rows.push({ kind: 'extension', key: `msg:${id}`, message });
    }
    return { before, after };
};

const isTextOnlyChange = (left: readonly Part[], right: readonly Part[]): boolean =>
    left.length === right.length && left.every((previous, index) => {
        const next = right[index];
        // A tool can change what the turn did without a new part id, so only
        // text may be a new object.
        return previous === next
            || (previous.type === 'text' && next.type === 'text' && previous.id === next.id);
    });

/**
 * The turn with the current parts of its live message, or the same turn when
 * that message is not in it. A text-only change keeps the turn's activity as
 * it is; any other change reads the turn again.
 */
export const withLiveParts = (
    turn: TurnRecord,
    { messageId, parts, revealAll }: {
        messageId: string | null | undefined;
        parts: Part[];
        /** Show all agent responses; see projectTurnActivity. */
        revealAll?: boolean;
    },
): TurnRecord => {
    const live = turn.assistantMessages.find(({ info }) => info.id === messageId);
    if (!live || live.parts === parts) return turn;

    const assistantMessages = turn.assistantMessages.map((message) => (
        message === live ? { ...message, parts } : message
    ));
    return isTextOnlyChange(live.parts, parts)
        ? { ...turn, assistantMessages }
        : withAssistantMessages(turn, assistantMessages, revealAll);
};
