import React from 'react';
import type { Part, TextPart } from '@/lib/chat/types';
import { usePausedThrottledValue } from '@/hooks/useDurationTicker';
import { MarkdownRenderer } from '../../MarkdownRenderer';
import { streamPerfCount, streamPerfObserve } from '@/stores/utils/streamDebug';
import { cn } from '@/lib/utils';

interface AssistantTextPartProps {
    part: Part;
    messageId: string;
    isStreaming: boolean;
    withinActivityRail?: boolean;
}

/** The part as held for the frame: memoized so a paused stream redraws it once a second. */
const AssistantTextContent = React.memo(({
    part,
    messageId,
    isStreaming,
    withinActivityRail,
}: {
    part: Part;
    messageId: string;
    isStreaming: boolean;
    withinActivityRail: boolean;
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
});

AssistantTextContent.displayName = 'AssistantTextContent';

/** Main-chat consumer: holds streamed text to the paused one-second cadence. */
const PausedAssistantTextContent: React.FC<Omit<AssistantTextPartProps, 'withinActivityRail'>> = ({
    part,
    messageId,
    isStreaming,
}) => {
    const held = usePausedThrottledValue({ part, isStreaming }, 1000);
    return (
        <AssistantTextContent
            part={held.part}
            messageId={messageId}
            isStreaming={held.isStreaming}
            withinActivityRail={false}
        />
    );
};

const AssistantTextPart: React.FC<AssistantTextPartProps> = ({
    part,
    messageId,
    isStreaming,
    withinActivityRail = false,
}) => (
    // The rail already holds its rows to 3 s, so it skips this 1 s throttle.
    withinActivityRail
        ? <AssistantTextContent part={part} messageId={messageId} isStreaming={isStreaming} withinActivityRail />
        : <PausedAssistantTextContent part={part} messageId={messageId} isStreaming={isStreaming} />
);

export default React.memo(AssistantTextPart);
