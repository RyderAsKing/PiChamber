import React from 'react';
import type { Part, TextPart } from '@/lib/chat/types';
import { MarkdownRenderer } from '../../MarkdownRenderer';
import { streamPerfCount, streamPerfObserve } from '@/stores/utils/streamDebug';
import { cn } from '@/lib/utils';

interface AssistantTextPartProps {
    part: Part;
    messageId: string;
    isStreaming: boolean;
    withinActivityRail?: boolean;
}

const AssistantTextPart: React.FC<AssistantTextPartProps> = ({
    part,
    messageId,
    isStreaming,
    withinActivityRail = false,
}) => {
    const text = (part as TextPart).text ?? '';

    streamPerfCount('ui.assistant_text_part.render');
    if (isStreaming) streamPerfCount('ui.assistant_text_part.render.streaming');
    streamPerfObserve('ui.assistant_text_part.display_len', text.length);

    if (!text.trim()) return null;

    return (
        <div
            // Prose rhythm: 12px top / 4px bottom padding (horizontal rhythm
            // lives on the chat column here, so only vertical spacing applies).
            className={cn(
                'group/assistant-text relative w-full min-w-0 break-words',
                withinActivityRail ? 'py-1' : 'pt-3 pb-1',
            )}
            data-chat-activity-text={withinActivityRail ? 'true' : undefined}
            data-chat-assistant-text="true"
        >
            <MarkdownRenderer
                content={text}
                cacheKey={part.id ?? messageId}
                isStreaming={isStreaming}
                variant={part.type === 'reasoning' ? 'reasoning' : 'assistant'}
            />
        </div>
    );
};

export default React.memo(AssistantTextPart);
