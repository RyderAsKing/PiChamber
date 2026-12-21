import type { Part, TextPart } from '@/lib/chat/types';

const isEmptyTextPart = (part: Part): boolean =>
    part.type === 'text' && !(part as TextPart).text?.trim();

/**
 * True for parts that render inside the user bubble itself. File parts render
 * in the message footer below the bubble, so ChatMessage uses this to skip the
 * bubble box for attachment-only messages instead of leaving an empty pill.
 */
export const isUserBubbleContentPart = (part: Part): boolean =>
    part.type === 'text' && !isEmptyTextPart(part);

export const filterRenderableAssistantParts = (parts: Part[]): Part[] =>
    parts.filter((part) => !isEmptyTextPart(part));

/**
 * Remove turn-progress parts from an assistant message whose final response is
 * rendered separately from the shared activity rail.
 */
export const filterAssistantFinalParts = (
    parts: Part[],
    activityPartIds: ReadonlySet<string>,
): Part[] => parts.filter((part) => (
    part.type !== 'tool' && part.type !== 'reasoning' && !activityPartIds.has(part.id)
));

/**
 * True when an assistant message has anything worth mounting: renderable
 * parts (non-empty text, reasoning, tools, files) or an error notice.
 * An `assistant.message.start` row arrives with no parts and stays empty
 * until the first delta/tool event, so ChatMessage uses this to skip the
 * padded wrapper instead of leaving a blank whitespace block.
 */
export const hasRenderableAssistantContent = (visibleParts: Part[], errorMessage?: string): boolean => {
    if (typeof errorMessage === 'string' && errorMessage.trim().length > 0) {
        return true;
    }
    return filterRenderableAssistantParts(visibleParts).length > 0;
};
