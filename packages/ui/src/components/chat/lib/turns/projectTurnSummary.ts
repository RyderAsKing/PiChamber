import type { ChatMessageEntry, TurnDiffStats, TurnSummaryRecord } from './types';

interface SummaryDiff {
    file?: string | null;
    additions?: number | null;
    deletions?: number | null;
}

interface UserSummaryPayload {
    body?: string | null;
    diffs?: SummaryDiff[] | null;
}

const getTextFromPart = (part: unknown): string | undefined => {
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

const isCompactionSummaryMessage = (message: ChatMessageEntry): boolean => {
    return (message.info as { summary?: unknown }).summary === true;
};

const isNonTextActivityPart = (part: ChatMessageEntry['parts'][number]): boolean => (
    part.type === 'tool' || (part.type === 'reasoning' && getTextFromPart(part) !== undefined)
);

/**
 * Finds the latest text part that sits after all tool/reasoning activity in a
 * stopped or still-streaming assistant message. Pi stamps every completed
 * non-error assistant message with `finish: 'stop'` (even tool-calling rounds),
 * so a live final reply (`finish === undefined`) must take precedence over an
 * earlier stopped message whose text preceded a tool call.
 */
const findLatestTrailingTextSummary = (
    assistantMessages: ChatMessageEntry[],
): TurnSummaryRecord | undefined => {
    for (let messageIndex = assistantMessages.length - 1; messageIndex >= 0; messageIndex -= 1) {
        const assistantMessage = assistantMessages[messageIndex];
        if (!assistantMessage) continue;
        if (isCompactionSummaryMessage(assistantMessage)) continue;

        const finish = (assistantMessage.info as { finish?: unknown }).finish;
        const canConfirmFinalText = finish === 'stop' || typeof finish !== 'string';

        for (let partIndex = assistantMessage.parts.length - 1; partIndex >= 0; partIndex -= 1) {
            const part = assistantMessage.parts[partIndex];
            if (!part) continue;
            if (isNonTextActivityPart(part)) {
                return undefined;
            }
            if (!canConfirmFinalText || part.type !== 'text') continue;

            const text = getTextFromPart(part);
            if (!text) continue;

            return {
                text,
                sourceMessageId: assistantMessage.info.id,
                sourcePartId: part.id ?? `${assistantMessage.info.id}-part-${partIndex}-text`,
            };
        }
    }

    return undefined;
};

const findLatestTextSummary = (
    assistantMessages: ChatMessageEntry[],
    requireStoppedMessage: boolean,
): TurnSummaryRecord | undefined => {
    for (let messageIndex = assistantMessages.length - 1; messageIndex >= 0; messageIndex -= 1) {
        const assistantMessage = assistantMessages[messageIndex];
        if (!assistantMessage) continue;
        if (isCompactionSummaryMessage(assistantMessage)) continue;
        if (requireStoppedMessage && (assistantMessage.info as { finish?: string | null }).finish !== 'stop') continue;

        for (let partIndex = assistantMessage.parts.length - 1; partIndex >= 0; partIndex -= 1) {
            const part = assistantMessage.parts[partIndex];
            if (!part || part.type !== 'text') continue;

            const text = getTextFromPart(part);
            if (!text) continue;

            return {
                text,
                sourceMessageId: assistantMessage.info.id,
                sourcePartId: part.id ?? `${assistantMessage.info.id}-part-${partIndex}-text`,
            };
        }
    }

    return undefined;
};

export const projectTurnSummary = (assistantMessages: ChatMessageEntry[]): TurnSummaryRecord => {
    return findLatestTrailingTextSummary(assistantMessages)
        ?? findLatestTextSummary(assistantMessages, true)
        ?? findLatestTextSummary(assistantMessages, false)
        ?? {};
};

export const projectTurnDiffStats = (userMessage: ChatMessageEntry): TurnDiffStats | undefined => {
    const summary = (userMessage.info as { summary?: UserSummaryPayload | null }).summary;
    const diffs = summary?.diffs;
    if (!Array.isArray(diffs) || diffs.length === 0) {
        return undefined;
    }

    let additions = 0;
    let deletions = 0;
    let files = 0;

    diffs.forEach((diff) => {
        if (!diff) return;

        const diffAdditions = typeof diff.additions === 'number' ? diff.additions : 0;
        const diffDeletions = typeof diff.deletions === 'number' ? diff.deletions : 0;

        if (diffAdditions !== 0 || diffDeletions !== 0) {
            files += 1;
        }

        additions += diffAdditions;
        deletions += diffDeletions;
    });

    if (files === 0) {
        return undefined;
    }

    return {
        additions,
        deletions,
        files,
    };
};
