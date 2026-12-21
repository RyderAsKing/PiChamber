import type { Part } from '@/lib/chat/types';

import { withAssistantMessages } from './projectTurnRecords';
import type { ChatMessageEntry, TurnRecord } from './types';

export type StreamingTailEntry =
    | {
        kind: 'ungrouped';
        key: string;
        message: ChatMessageEntry;
        previousMessage?: ChatMessageEntry;
        nextMessage?: ChatMessageEntry;
    }
    | { kind: 'turn'; key: string; turn: TurnRecord; isLastTurn: boolean };

const isTextOnlyChange = (left: readonly Part[], right: readonly Part[]): boolean =>
    left.length === right.length && left.every((previous, index) => {
        const next = right[index];
        // A tool can change what the turn did without a new part id, so only
        // text may be a new object.
        return previous === next
            || (previous.type === 'text' && next.type === 'text' && previous.id === next.id);
    });

/**
 * The tail entry with the live message's current parts. The same entry comes
 * back when the live message is not in it. A text-only change keeps the turn's
 * activity as it is; any other change reads the turn again.
 */
export const buildLiveStreamingEntry = <TEntry extends StreamingTailEntry>(
    entry: TEntry,
    { activeStreamingMessageId, liveParts, revealAll }: {
        activeStreamingMessageId: string | null | undefined;
        liveParts: Part[];
        /** Show all agent responses; see projectTurnActivity. */
        revealAll?: boolean;
    },
): TEntry => {
    const isStale = ({ info, parts }: ChatMessageEntry): boolean =>
        info.id === activeStreamingMessageId && parts !== liveParts;

    if (entry.kind === 'ungrouped') {
        return isStale(entry.message)
            ? { ...entry, message: { ...entry.message, parts: liveParts } }
            : entry;
    }

    const { turn } = entry;
    const live = turn.assistantMessages.find(isStale);
    if (!live) return entry;

    const assistantMessages = turn.assistantMessages.map((message) => (
        message === live ? { ...message, parts: liveParts } : message
    ));
    return {
        ...entry,
        turn: isTextOnlyChange(live.parts, liveParts)
            ? { ...turn, assistantMessages }
            : withAssistantMessages(turn, assistantMessages, revealAll),
    };
};
