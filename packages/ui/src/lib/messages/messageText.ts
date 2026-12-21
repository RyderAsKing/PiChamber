import type { Part, TextPart } from '@/lib/chat/types';

export const flattenAssistantTextParts = (parts: Part[]): string => {
    const textParts = parts
        .filter((part): part is TextPart => part.type === 'text')
        .map((part) => (part.text || '').trim())
        .filter((text) => text.length > 0);

    const combined = textParts.join('\n');
    return combined.replace(/\n\s*\n+/g, '\n');
};
