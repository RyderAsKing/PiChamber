import type { Part, TextPart, ToolPart } from '@/lib/chat/types';

import type { ChatMessageEntry, TurnActivityRecord, TurnSummaryRecord } from './types';

const NO_REVEALED_PART_IDS: ReadonlySet<string> = new Set();

const hasText = (part: Part): boolean => Boolean((part as TextPart).text?.trim());

/** A reply still being written may be the answer. One that failed is not. */
const canAnswer = ({ info }: ChatMessageEntry): boolean => info.finish === undefined || info.finish === 'stop';

/**
 * The turn's last reply text. Text that no work follows comes first, then text
 * from a message that stopped normally. Pi marks every finished message as
 * stopped, also one that only called tools, so `finish` alone does not say
 * which text is the answer.
 */
const findSummary = (assistantMessages: ChatMessageEntry[]): { summary: TurnSummaryRecord; workFollows: boolean } => {
    let stopped: TurnSummaryRecord | undefined;
    let latest: TurnSummaryRecord | undefined;
    let workFollows = false;
    for (const message of [...assistantMessages].reverse()) {
        for (const part of [...message.parts].reverse()) {
            if (part.type === 'tool' || (part.type === 'reasoning' && hasText(part))) workFollows = true;
            if (part.type !== 'text' || !hasText(part)) continue;
            const found = { sourceMessageId: message.info.id, sourcePartId: part.id };
            if (!workFollows && canAnswer(message)) return { summary: found, workFollows };
            if (message.info.finish === 'stop') stopped ??= found;
            latest ??= found;
        }
    }
    return { summary: stopped ?? latest ?? {}, workFollows };
};

/**
 * Splits a turn's parts into its work (tools, thinking, and the reply text
 * written along the way) and the reply it ends on.
 *
 * With `revealAll`, `revealedPartIds` names that mid-turn text, so the response
 * block shows it above the final reply. It stays in the activity rail too, so
 * the rail keeps the text between the tool calls it explains.
 *
 * Text that work follows is progress, also when it is the last text so far.
 * `foldedReplyPartId` then names it, for `settleTurnReply`.
 */
export const projectTurnActivity = (
    assistantMessages: ChatMessageEntry[],
    revealAll = false,
): {
    summary: TurnSummaryRecord;
    activityParts: TurnActivityRecord[];
    revealedPartIds: ReadonlySet<string>;
    foldedReplyPartId: string | undefined;
} => {
    const { summary, workFollows } = findSummary(assistantMessages);
    const activityParts: TurnActivityRecord[] = [];
    const turnHasWork = assistantMessages.some(({ parts }) => (
        parts.some((part) => part.type === 'tool' || part.type === 'reasoning')
    ));
    let beforeSummary = summary.sourcePartId !== undefined;
    let foldedReplyPartId: string | undefined;

    assistantMessages.forEach((message) => {
        const { info } = message;
        const stopped = canAnswer(message);

        message.parts.forEach((part) => {
            const isSummary = info.id === summary.sourceMessageId && part.id === summary.sourcePartId;
            if (isSummary) beforeSummary = false;
            if (isSummary && stopped && workFollows) foldedReplyPartId = part.id;

            let kind: TurnActivityRecord['kind'];
            if (part.type === 'tool') {
                kind = 'tool';
            } else if (part.type === 'reasoning' && hasText(part)) {
                kind = 'reasoning';
            } else if (
                part.type === 'text'
                && hasText(part)
                && !(isSummary && stopped && !workFollows)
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
        foldedReplyPartId,
    };
};
