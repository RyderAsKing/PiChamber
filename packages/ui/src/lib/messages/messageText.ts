import type { Part, TextPart } from '@/lib/chat/types';

/** A message's written text, as copied: its text parts as paragraphs, blank lines kept. */
export const messageText = (parts: readonly Part[]): string => parts
    .flatMap((part) => (part.type === 'text' ? (part as TextPart).text?.trim() || [] : []))
    .join('\n\n');
