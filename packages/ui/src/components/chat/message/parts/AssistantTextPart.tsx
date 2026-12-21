import React from 'react';
import type { Part, TextPart } from '@/lib/chat/types';
import { MarkdownRenderer } from '../../MarkdownRenderer';
import type { StreamPhase, ToolPopupContent } from '../types';
import type { ContentChangeReason } from '@/hooks/useChatAutoFollow';
import { useStreamingTextThrottle } from '../../hooks/useStreamingTextThrottle';
import { streamPerfCount, streamPerfObserve } from '@/stores/utils/streamDebug';
import { cn } from '@/lib/utils';

interface AssistantTextPartProps {
    part: Part;
    sessionId?: string;
    messageId: string;
    streamPhase: StreamPhase;
    onContentChange?: (reason?: ContentChangeReason, messageId?: string) => void;
    onShowPopup?: (content: ToolPopupContent) => void;
    withinActivityRail?: boolean;
}

const AssistantTextPart: React.FC<AssistantTextPartProps> = ({
    part,
    messageId,
    streamPhase,
    onShowPopup,
    withinActivityRail = false,
}) => {
    // Use part directly from props — parent provides the latest version from the store.
    // No store subscription here to avoid re-render cascade from unrelated delta events.
    const textContent = (part as TextPart).text ?? '';
    const isStreaming = streamPhase === 'streaming' || streamPhase === 'cooldown';

    streamPerfCount('ui.assistant_text_part.render');
    if (isStreaming) {
        streamPerfCount('ui.assistant_text_part.render.streaming');
    }

    const throttledTextContent = useStreamingTextThrottle({
        text: textContent,
        isStreaming,
        identityKey: `${messageId}:${part.id}`,
    });

    const displayTextContent = isStreaming ? throttledTextContent : textContent;

    streamPerfObserve('ui.assistant_text_part.display_len', displayTextContent.length);

    if (displayTextContent.trim().length === 0) return null;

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
                content={displayTextContent}
                part={part}
                messageId={messageId}
                isAnimated={false}
                isStreaming={isStreaming}
                variant={part.type === 'reasoning' ? 'reasoning' : 'assistant'}
                enableFileReferences={false}
                onShowPopup={onShowPopup}
            />
        </div>
    );
};

export default React.memo(AssistantTextPart);
