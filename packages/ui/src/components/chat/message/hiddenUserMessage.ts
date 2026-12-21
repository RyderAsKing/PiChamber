import type { Message, Part } from '@/lib/chat/types';

/**
 * A user message with nothing to show, such as one an extension sent without
 * text. Turns separated only by such messages render as one continuous flow.
 */
export const isHiddenUserMessage = (
    entry: { info: Message; parts: Part[] } | null | undefined
): boolean => entry?.info.role === 'user' && entry.parts.length === 0;
