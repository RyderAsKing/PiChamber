import type { Part, TextPart, ToolPart } from '@/lib/chat/types';

import type { ChatMessageEntry, TurnActivityRecord, TurnSummaryRecord } from './types';

const NO_REVEALED_PART_IDS: ReadonlySet<string> = new Set();

const hasText = (part: Part): boolean => Boolean((part as TextPart).text?.trim());

/** The last reply text, from a message that stopped normally when there is one. */
const findSummary = (assistantMessages: ChatMessageEntry[]): TurnSummaryRecord => {
    for (const requireStop of [true, false]) {
        for (let index = assistantMessages.length - 1; index >= 0; index -= 1) {
            const { info, parts } = assistantMessages[index];
            if (requireStop && info.finish !== 'stop') continue;
            const part = parts.filter((candidate) => candidate.type === 'text' && hasText(candidate)).at(-1);
            if (part) return { sourceMessageId: info.id, sourcePartId: part.id };
        }
    }
    return {};
};

/**
 * Splits a turn's parts into its work (tools, thinking, and the reply text
 * written along the way) and the reply it ends on.
 *
 * With `revealAll`, `revealedPartIds` names that mid-turn text, so the response
 * block shows it above the final reply. It stays in the activity rail too, so
 * the rail keeps the text between the tool calls it explains.
 */
export const projectTurnActivity = (
    assistantMessages: ChatMessageEntry[],
    revealAll = false,
): {
    summary: TurnSummaryRecord;
    activityParts: TurnActivityRecord[];
    revealedPartIds: ReadonlySet<string>;
} => {
    const summary = findSummary(assistantMessages);
    const activityParts: TurnActivityRecord[] = [];
    const turnHasWork = assistantMessages.some(({ parts }) => (
        parts.some((part) => part.type === 'tool' || part.type === 'reasoning')
    ));
    let beforeSummary = summary.sourcePartId !== undefined;

    assistantMessages.forEach(({ info, parts }) => {
        const stopped = info.finish === undefined || info.finish === 'stop';

        parts.forEach((part) => {
            const isSummary = info.id === summary.sourceMessageId && part.id === summary.sourcePartId;
            if (isSummary) beforeSummary = false;

            let kind: TurnActivityRecord['kind'];
            if (part.type === 'tool') {
                kind = 'tool';
            } else if (part.type === 'reasoning' && hasText(part)) {
                kind = 'reasoning';
            } else if (
                part.type === 'text'
                && hasText(part)
                && !(isSummary && stopped)
                && (!stopped || turnHasWork || beforeSummary)
            ) {
                kind = 'justification';
            } else {
                return;
            }

            activityParts.push({
                id: part.id,
                messageId: info.id,
                part,
                kind,
                endedAt: (part as ToolPart).state?.time?.end,
            });
        });
    });

    const revealed = revealAll ? activityParts.filter(({ kind }) => kind === 'justification') : [];
    return {
        summary,
        activityParts,
        revealedPartIds: revealed.length > 0 ? new Set(revealed.map(({ id }) => id)) : NO_REVEALED_PART_IDS,
    };
};
