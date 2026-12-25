import { ACTIVITY_STANDALONE_TOOL_NAMES } from './constants';
import type {
    ChatMessageEntry,
    TurnActivityGroup,
    TurnActivityRecord,
    TurnPartRecord,
} from './types';

const isStandaloneTool = (toolName: unknown): boolean => {
    return typeof toolName === 'string' && ACTIVITY_STANDALONE_TOOL_NAMES.has(toolName.toLowerCase());
};

const getPartEndTime = (part: unknown): number | undefined => {
    const stateEnd = (part as { state?: { time?: { end?: unknown } } }).state?.time?.end;
    if (typeof stateEnd === 'number') {
        return stateEnd;
    }
    const timeEnd = (part as { time?: { end?: unknown } }).time?.end;
    return typeof timeEnd === 'number' ? timeEnd : undefined;
};

const getPartText = (part: unknown): string | undefined => {
    const text = (part as { text?: unknown }).text;
    if (typeof text === 'string' && text.trim().length > 0) {
        return text;
    }
    const content = (part as { content?: unknown }).content;
    if (typeof content === 'string' && content.trim().length > 0) {
        return content;
    }
    return undefined;
};

const getMessageFinish = (message: ChatMessageEntry): string | undefined => {
    const finish = (message.info as { finish?: unknown }).finish;
    return typeof finish === 'string' ? finish : undefined;
};

const isCompactionSummaryMessage = (message: ChatMessageEntry): boolean => {
    return (message.info as { summary?: unknown }).summary === true;
};

const buildTurnPartRecord = (
    turnId: string,
    messageId: string,
    part: ChatMessageEntry['parts'][number],
    partIndex: number,
): TurnPartRecord => {
    return {
        id: part.id ?? `${messageId}-part-${partIndex}-${part.type}`,
        turnId,
        messageId,
        part,
        partIndex,
        endedAt: getPartEndTime(part),
    };
};

interface ProjectActivityInput {
    turnId: string;
    assistantMessages: ChatMessageEntry[];
    summarySourceMessageId?: string;
    summarySourcePartId?: string;
    showTextJustificationActivity: boolean;
    /**
     * True also shows every mid-turn response in the response block, in turn
     * order above the final response. The responses stay in the activity rail
     * too, so the rail keeps the text between the tool calls it explains.
     * Compaction summaries stay in the rail only.
     */
    revealAllJustification?: boolean;
}

interface ProjectActivityResult {
    activityParts: TurnActivityRecord[];
    activitySegments: TurnActivityGroup[];
    /** Justification part ids the response block also shows; empty when off. */
    revealedPartIds: ReadonlySet<string>;
    /** The summary text, when it is in the rail only because activity follows it. */
    foldedReplyPartId?: string;
    hasTools: boolean;
    hasReasoning: boolean;
}

const NO_REVEALED_PART_IDS: ReadonlySet<string> = new Set();

export const projectTurnActivity = (input: ProjectActivityInput): ProjectActivityResult => {
    const activityParts: TurnActivityRecord[] = [];
    const revealedPartIds = new Set<string>();
    let hasTools = false;
    let hasReasoning = false;
    let foldedReplyPartId: string | undefined;
    let lastNonTextActivityMessageIndex = -1;
    let lastNonTextActivityPartIndex = -1;

    input.assistantMessages.forEach((message, messageIndex) => {
        message.parts.forEach((part, partIndex) => {
            if (part.type === 'tool') {
                hasTools = true;
                lastNonTextActivityMessageIndex = messageIndex;
                lastNonTextActivityPartIndex = partIndex;
                return;
            }

            if (part.type === 'reasoning' && getPartText(part)) {
                hasReasoning = true;
                lastNonTextActivityMessageIndex = messageIndex;
                lastNonTextActivityPartIndex = partIndex;
            }
        });
    });

    const taskMessageById = new Map<string, string>();
    const taskOrder: string[] = [];
    const summarySourceMessageIndex = input.summarySourceMessageId
        ? input.assistantMessages.findIndex((message) => message.info.id === input.summarySourceMessageId)
        : -1;
    const summarySourcePartIndex = summarySourceMessageIndex >= 0 && input.summarySourcePartId
        ? input.assistantMessages[summarySourceMessageIndex]?.parts.findIndex((part, partIndex) => (
            (part.id ?? `${input.assistantMessages[summarySourceMessageIndex]?.info.id}-part-${partIndex}-${part.type}`)
            === input.summarySourcePartId
        )) ?? -1
        : -1;
    const turnHasNonTextActivity = input.assistantMessages.some((message) => (
        message.parts.some((part) => part.type === 'tool' || part.type === 'reasoning')
    ));
    const partsByAfterTool = new Map<string | null, TurnActivityRecord[]>();
    let currentAfterToolPartId: string | null = null;

    input.assistantMessages.forEach((message, messageIndex) => {
        const finish = getMessageFinish(message);
        const messageHasTool = message.parts.some((part) => part.type === 'tool');
        const messageIsCompactionSummary = isCompactionSummaryMessage(message);

        message.parts.forEach((part, partIndex) => {
            const isTool = part.type === 'tool';

            const text = part.type === 'reasoning' || part.type === 'text'
                ? getPartText(part)
                : undefined;
            const partId = part.id ?? `${message.info.id}-part-${partIndex}-${part.type}`;

            const toolName = isTool
                ? (part as { tool?: unknown }).tool
                : undefined;
            const standaloneTool = isTool && isStandaloneTool(toolName);
            if (standaloneTool) {
                const toolPartId = partId;
                if (!taskMessageById.has(toolPartId)) {
                    taskMessageById.set(toolPartId, message.info.id);
                    taskOrder.push(toolPartId);
                }
                currentAfterToolPartId = toolPartId;
            }

            const isBeforeLastNonTextActivity = lastNonTextActivityMessageIndex >= 0
                && (
                    messageIndex < lastNonTextActivityMessageIndex
                    || (messageIndex === lastNonTextActivityMessageIndex
                        && partIndex < lastNonTextActivityPartIndex)
                );
            const isSummaryText = part.type === 'text'
                && typeof text === 'string'
                && (finish === 'stop' || typeof finish !== 'string')
                && input.summarySourceMessageId === message.info.id
                && input.summarySourcePartId === partId;
            const isConfirmedSummaryText = isSummaryText && !isBeforeLastNonTextActivity;
            const isBeforeSummaryText = summarySourceMessageIndex >= 0
                && (
                    messageIndex < summarySourceMessageIndex
                    || (messageIndex === summarySourceMessageIndex
                        && summarySourcePartIndex >= 0
                        && partIndex < summarySourcePartIndex)
                );

            let kind: TurnActivityRecord['kind'] | null = null;
            if (isTool) {
                kind = 'tool';
            } else if (part.type === 'reasoning') {
                if (text) {
                    kind = 'reasoning';
                }
            } else if (
                input.showTextJustificationActivity
                && part.type === 'text'
                && text
                && (
                    messageIsCompactionSummary
                    || (
                        !isConfirmedSummaryText
                        && (
                            messageHasTool
                            || (typeof finish === 'string' && finish !== 'stop')
                            || turnHasNonTextActivity
                            || isBeforeSummaryText
                        )
                    )
                )
            ) {
                kind = 'justification';
            }

            if (!kind) {
                return;
            }

            const activity: TurnActivityRecord = {
                ...buildTurnPartRecord(input.turnId, message.info.id, part, partIndex),
                kind,
            };
            activityParts.push(activity);
            if (kind === 'justification' && isSummaryText && !messageIsCompactionSummary) {
                foldedReplyPartId = activity.id;
            }
            if (
                kind === 'justification'
                && input.revealAllJustification === true
                && !messageIsCompactionSummary
            ) {
                revealedPartIds.add(activity.id);
            }

            if (kind === 'tool' && standaloneTool) {
                return;
            }

            const list = partsByAfterTool.get(currentAfterToolPartId) ?? [];
            list.push(activity);
            partsByAfterTool.set(currentAfterToolPartId, list);
        });
    });

    const activitySegments: TurnActivityGroup[] = [];

    const pickStartAnchor = (segmentParts: TurnActivityRecord[]): string | undefined => {
        if (segmentParts.length === 0) {
            return undefined;
        }

        const countByMessage = new Map<string, number>();
        segmentParts.forEach((activity) => {
            countByMessage.set(activity.messageId, (countByMessage.get(activity.messageId) ?? 0) + 1);
        });

        let firstWithAny: string | undefined;
        for (const message of input.assistantMessages) {
            const count = countByMessage.get(message.info.id) ?? 0;
            if (count > 0 && !firstWithAny) {
                firstWithAny = message.info.id;
            }
        }

        return firstWithAny;
    };

    const orderedKeys: Array<string | null> = [null, ...taskOrder];
    orderedKeys.forEach((afterToolPartId) => {
        const segmentParts = partsByAfterTool.get(afterToolPartId) ?? [];
        if (segmentParts.length === 0) {
            return;
        }

        const anchorMessageId = afterToolPartId === null
            ? pickStartAnchor(segmentParts)
            : taskMessageById.get(afterToolPartId);

        if (!anchorMessageId) {
            return;
        }

        activitySegments.push({
            id: `${input.turnId}:${anchorMessageId}:${afterToolPartId ?? 'start'}`,
            anchorMessageId,
            afterToolPartId,
            parts: segmentParts,
        });
    });

    return {
        activityParts,
        activitySegments,
        revealedPartIds: revealedPartIds.size > 0 ? revealedPartIds : NO_REVEALED_PART_IDS,
        foldedReplyPartId,
        hasTools,
        hasReasoning,
    };
};
