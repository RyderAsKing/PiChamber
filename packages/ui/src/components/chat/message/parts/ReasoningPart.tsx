import React from 'react';
import type { ReasoningPart as ReasoningPartType, Part } from '@/lib/chat/types';
import { usePausedThrottledValue } from '@/hooks/useDurationTicker';
import { cn } from '@/lib/utils';
import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import { Icon } from '@/components/icon/Icon';
import { MarkdownRenderer } from '../../MarkdownRenderer';
import { MinDurationShineText } from './MinDurationShineText';
import { TOOL_NORMAL_TITLE_STYLE } from './toolPartStyles';
import { CollapsePanel } from '../../CollapsePanel';
import { useContentChange } from '../../contentChangeContext';

const cleanReasoningText = (text: string): string => text
    .split('\n')
    .map((line) => line.replace(/^>\s?/, '').trimEnd())
    .filter((line) => line.length > 0)
    .join('\n')
    .trim();

const SUMMARY_MAX_CHARS = 80;
const LIVE_REASONING_LINE_LIMIT = 40;
const LIVE_REASONING_CHAR_LIMIT = 4000;

/** Strip common markdown syntax so the header preview reads as plain text. */
const stripMarkdown = (text: string): string =>
    text
        // Empty HTML comments are frequently appended by model tool wrappers.
        .replace(/<!--\s*-->/g, '')
        // Fenced code blocks → keep inner text on one line
        .replace(/```[\w]*\n?([\s\S]*?)```/g, (_, inner: string) => inner.trim())
        // Inline code
        .replace(/`([^`]+)`/g, '$1')
        // Bold + italic (*** / __)
        .replace(/\*{1,3}([^*]+)\*{1,3}/g, '$1')
        .replace(/_{1,3}([^_]+)_{1,3}/g, '$1')
        // Headings (# ## ###)
        .replace(/^#{1,6}\s+/gm, '')
        // Links [label](url) → label
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        // Blockquote markers
        .replace(/^>\s?/gm, '')
        // Horizontal rules
        .replace(/^[-*_]{3,}\s*$/gm, '')
        // Remaining leading/trailing punctuation from stripped markers
        .trim();

const truncateReasoningPreview = (text: string): string => {
    if (text.length <= SUMMARY_MAX_CHARS) {
        return text;
    }
    const cut = text.lastIndexOf(' ', SUMMARY_MAX_CHARS);
    const end = cut > 0 ? cut : SUMMARY_MAX_CHARS;
    return `${text.substring(0, end).trimEnd()}…`;
};

const getReasoningSummary = (text: string): string => {
    // Strip markdown, then collapse all whitespace runs into single spaces.
    const flat = stripMarkdown(text).replace(/\s+/g, ' ').trim();
    return truncateReasoningPreview(flat);
};

/** Header preview while thinking streams: only the latest line, not the whole blob. */
const getLatestReasoningLine = (text: string): string => {
    const visible = text.trimEnd();
    const line = visible.slice(visible.lastIndexOf('\n') + 1);
    return truncateReasoningPreview(stripMarkdown(line).replace(/\s+/g, ' ').trim());
};

/** Expanded live thinking keeps a bounded DOM, not the full growing transcript. */
const liveReasoningWindow = (text: string): string => {
    let lines = 1;
    let windowStart = 0;
    for (let index = text.length - 1; index >= 0; index -= 1) {
        if (text.charCodeAt(index) !== 10) {
            continue;
        }
        lines += 1;
        if (lines > LIVE_REASONING_LINE_LIMIT) {
            windowStart = index + 1;
            break;
        }
    }
    const windowed = windowStart > 0 ? text.slice(windowStart) : text;
    if (windowed.length <= LIVE_REASONING_CHAR_LIMIT) {
        return windowed;
    }
    return windowed.slice(-LIVE_REASONING_CHAR_LIMIT);
};

interface ReasoningPartProps {
    part: Part;
    /** Whether the message is being written; Pi says which of its parts still are. */
    isStreaming: boolean;
}

/** Pi's thinking as one line, which opens to all of it. Only the person opens and closes it. */
const ReasoningPart: React.FC<ReasoningPartProps> = ({ part, isStreaming: isMessageStreaming }) => {
    const held = usePausedThrottledValue(
        React.useMemo(() => ({ part, isMessageStreaming }), [part, isMessageStreaming]),
        3000,
    );
    const { text: rawText = '', streaming } = held.part as ReasoningPartType;
    const isStreaming = held.isMessageStreaming && streaming === true;
    const text = React.useMemo(() => cleanReasoningText(rawText), [rawText]);

    const contentChanged = useContentChange();
    const [isExpanded, setIsExpanded] = React.useState(false);
    const contentId = React.useId();
    // A block that arrives while Pi thinks fades in; one from history is just there.
    const [arrivedLive] = React.useState(isStreaming);
    const scrollRef = React.useRef<HTMLElement | null>(null);
    const followsEndRef = React.useRef(true);

    const summary = React.useMemo(
        () => (isStreaming ? getLatestReasoningLine(text) : getReasoningSummary(text)),
        [isStreaming, text],
    );

    const handleToggle = () => {
        setIsExpanded(!isExpanded);
        // Closing shrinks the timeline, and the scroll events that follow must
        // not read as the person scrolling away.
        contentChanged(isExpanded ? 'animation' : 'structural');
    };

    React.useLayoutEffect(() => {
        if (!isStreaming || !isExpanded) {
            followsEndRef.current = true;
            return;
        }
        const element = scrollRef.current;
        if (element && followsEndRef.current) element.scrollTop = element.scrollHeight;
    }, [isExpanded, isStreaming, text]);

    if (!text) return null;

    return (
        <div className={arrivedLive ? 'oc-step-in' : undefined}>
            <div
                role="button"
                tabIndex={0}
                aria-expanded={isExpanded}
                aria-controls={contentId}
                aria-label={isExpanded ? 'Collapse reasoning trace' : 'Expand reasoning trace'}
                className="group/tool flex cursor-pointer items-center gap-1.5 py-1 pl-px pr-2"
                data-chat-activity-row="true"
                onClick={handleToggle}
                onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return;
                    event.preventDefault();
                    handleToggle();
                }}
            >
                <div className="flex h-5 flex-shrink-0 items-center gap-1.5">
                    <div className="relative flex h-5 w-3.5 items-center justify-center text-[var(--tools-icon)]">
                        <Icon
                            name="brain-ai-3"
                            className={cn('absolute h-3.5 w-3.5 transition-opacity', isExpanded ? 'opacity-0' : 'group-hover/tool:opacity-0')}
                        />
                        <Icon
                            name={isExpanded ? 'arrow-down-s' : 'arrow-right-s'}
                            className={cn('absolute h-3.5 w-3.5 transition-opacity', !isExpanded && 'opacity-0 group-hover/tool:opacity-100')}
                        />
                    </div>
                    <MinDurationShineText
                        active={isStreaming}
                        className="flex h-5 items-center typography-ui-label font-medium !leading-none"
                        style={TOOL_NORMAL_TITLE_STYLE}
                        title="Thinking"
                    >
                        Thinking
                    </MinDurationShineText>
                </div>
                {!isExpanded && summary ? (
                    <span
                        className="flex h-5 min-w-0 flex-1 items-center truncate typography-code font-mono text-[length:var(--text-code)] leading-none tracking-normal text-[var(--tools-description)] opacity-80"
                        title={summary}
                    >
                        {summary}
                    </span>
                ) : null}
            </div>

            <CollapsePanel id={contentId} isOpen={isExpanded}>
                <ScrollableOverlay
                    ref={scrollRef}
                    as="div"
                    outerClassName="oc-reasoning-scroll mt-0.5 max-h-80 w-full min-w-0"
                    className="p-0"
                    useScrollShadow
                    scrollShadowSize={36}
                    userIntentOnly
                    onWheelCapture={(event: React.WheelEvent<HTMLElement>) => {
                        if (event.deltaY < 0) followsEndRef.current = false;
                    }}
                    onScroll={(event: React.UIEvent<HTMLElement>) => {
                        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
                        followsEndRef.current = scrollHeight - scrollTop - clientHeight <= 2;
                    }}
                >
                    {isStreaming ? (
                        <div className="markdown-content markdown-reasoning w-full min-w-0 whitespace-pre-wrap break-words">
                            {liveReasoningWindow(text)}
                        </div>
                    ) : (
                        <MarkdownRenderer content={text} cacheKey={held.part.id} variant="reasoning" />
                    )}
                </ScrollableOverlay>
            </CollapsePanel>
        </div>
    );
};

export default React.memo(ReasoningPart);
