import React from 'react';

import { Button } from '@/components/ui/button';
import { usePausedThrottledValue } from '@/hooks/useDurationTicker';
import { cn } from '@/lib/utils';
import { normalizeToolName } from '@/lib/chat/tools';
import type { ToolPart as ToolPartType } from '@/lib/chat/types';
import type { ChatMessageEntry, TurnActivityRecord, TurnRecord } from '../lib/turns/types';
import { CollapsePanel } from '../CollapsePanel';
import { useContentChange } from '../contentChangeContext';
import { readExtensionNotice } from '../lib/turns/applyExtensionNoticeOverlay';
import { messageCreatedAtById, splitNoticesByAnchors } from '../lib/turns/placeTurnNotices';
import { ExtensionNoticeRow } from '../message/parts/extension/ExtensionNoticeRow';
import {
    ACTIVITY_LOAD_BATCH_SIZE,
    getVisibleTurnActivity,
    INITIAL_VISIBLE_TOOL_COUNT,
} from './turnActivityModel';
import { activityPanelId } from './turnActivityDisclosure';
import AssistantTextPart from '../message/parts/AssistantTextPart';
import ReasoningPart from '../message/parts/ReasoningPart';
import { ReadToolRow } from '../message/parts/ReadToolRow';
import ToolPart from '../message/parts/ToolPart';
import { arePartsEqual } from '../message/renderCompare';

// Which tool rows are open, so a row that scrolls away and back stays as it was.
const REMEMBERED_OPEN_TOOLS = 4000;
const openTools = new Set<string>();

const useToolDisclosure = (key: string) => {
    const [isExpanded, setIsExpanded] = React.useState(() => openTools.has(key));
    const toggle = React.useCallback(() => {
        const open = !openTools.has(key);
        if (open) openTools.add(key);
        else openTools.delete(key);
        if (openTools.size > REMEMBERED_OPEN_TOOLS) openTools.delete(openTools.values().next().value!);
        setIsExpanded(open);
    }, [key]);
    return { isExpanded, toggle };
};

const TurnToolRow = React.memo(({ activity, arrives }: {
    activity: TurnActivityRecord;
    /** Pi called it just now, while the rail was in view. */
    arrives: boolean;
}) => {
    const { isExpanded, toggle } = useToolDisclosure(`${activity.messageId}:${activity.id}`);
    // Decided once, so a later render cannot take the entrance away halfway.
    const [animate] = React.useState(arrives);
    const part = usePausedThrottledValue(activity.part as ToolPartType, 3000);

    return (
        <div className={animate ? 'oc-step-in' : undefined}>
            {normalizeToolName(part.tool) === 'read'
                ? <ReadToolRow part={part} animate={animate} />
                : <ToolPart part={part} isExpanded={isExpanded} onToggle={toggle} animate={animate} />}
        </div>
    );
}, ({ activity: previous }, { activity: next }) => (
    previous.messageId === next.messageId && arePartsEqual([previous.part], [next.part])
));

TurnToolRow.displayName = 'TurnToolRow';

/** An assistant-text row in the rail, holding its streamed content to the paused cadence. */
const RailAssistantTextRow = React.memo(({ part, messageId, isStreaming }: {
    part: TurnActivityRecord['part'];
    messageId: string;
    isStreaming: boolean;
}) => {
    const held = usePausedThrottledValue(
        React.useMemo(() => ({ part, isStreaming }), [part, isStreaming]),
        3000,
    );
    return (
        <AssistantTextPart
            part={held.part}
            messageId={messageId}
            isStreaming={held.isStreaming}
            withinActivityRail
        />
    );
});

RailAssistantTextRow.displayName = 'RailAssistantTextRow';

/** A live notice shown among the rail's rows, at the time it arrived. */
const TurnRailNoticeRow = React.memo(({ notice }: { notice: ChatMessageEntry }) => {
    const read = readExtensionNotice(notice);
    if (!read) return null;
    return <ExtensionNoticeRow messageId={notice.info.id} level={read.level} message={read.text} />;
});

TurnRailNoticeRow.displayName = 'TurnRailNoticeRow';

/** The turn's tool calls, thinking and progress text, with the notices between them. */
const RailRows: React.FC<{
    turn: TurnRecord;
    notices: ChatMessageEntry[];
    isExpanded: boolean;
    isWorking: boolean;
    streamingMessageId: string | null;
    hideText: boolean;
}> = ({ turn, notices, isExpanded, isWorking, streamingMessageId, hideText }) => {
    const contentChanged = useContentChange();
    const [visibleToolCount, setVisibleToolCount] = React.useState(INITIAL_VISIBLE_TOOL_COUNT);
    const activityParts = usePausedThrottledValue(turn.activityParts, 1000);
    const { activities, hiddenToolCount } = React.useMemo(
        () => getVisibleTurnActivity(activityParts, visibleToolCount),
        [activityParts, visibleToolCount],
    );
    // Rows drawn with the rail itself are already there; only later ones arrive.
    const arrivesRef = React.useRef(false);
    React.useEffect(() => {
        arrivesRef.current = isWorking;
    }, [isWorking]);

    // Splitting over the visible rows keeps a notice older than the hidden
    // rows at the top of what shows instead of hiding it.
    const split = React.useMemo(() => {
        const createdById = messageCreatedAtById(turn.assistantMessages);
        return splitNoticesByAnchors(notices, activities.map(({ id, messageId }) => ({
            id,
            createdAt: createdById.get(messageId),
        })));
    }, [activities, notices, turn.assistantMessages]);

    const renderActivity = (activity: TurnActivityRecord): React.ReactNode => {
        const { id, kind, messageId, part } = activity;
        if (kind === 'tool') return <TurnToolRow key={id} activity={activity} arrives={arrivesRef.current} />;
        const isStreaming = messageId === streamingMessageId;
        if (kind === 'reasoning') return <ReasoningPart key={id} part={part} isStreaming={isStreaming} />;
        return hideText ? null : <RailAssistantTextRow key={id} part={part} messageId={messageId} isStreaming={isStreaming} />;
    };
    const renderNotice = (notice: ChatMessageEntry) => <TurnRailNoticeRow key={notice.info.id} notice={notice} />;

    return (
        <>
            {isExpanded && hiddenToolCount > 0 ? (
                <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="-ml-1.5 mb-0.5 justify-start px-1.5 text-muted-foreground"
                    onClick={() => {
                        setVisibleToolCount(visibleToolCount + ACTIVITY_LOAD_BATCH_SIZE);
                        contentChanged('structural');
                    }}
                >
                    Load earlier activity
                </Button>
            ) : null}
            {/* One keyed list, so a notice keeps its row as later rows arrive below it. */}
            <div className="min-w-0 space-y-1" data-chat-activity-list="true">
                {activities.flatMap((activity) => [
                    ...(split.beforeById.get(activity.id) ?? []).map(renderNotice),
                    renderActivity(activity),
                ])}
                {split.trailing.map(renderNotice)}
            </div>
        </>
    );
};

const TurnActivityRail: React.FC<React.ComponentProps<typeof RailRows>> = (props) => {
    const { turn, isExpanded } = props;
    return (
        <div className="chat-message-column">
            <div
                className="relative min-w-0 pl-[18px]"
                data-turn-activity-rail="true"
                data-turn-activity-expanded={isExpanded ? 'true' : 'false'}
            >
                <CollapsePanel id={activityPanelId(turn.turnId)} isOpen={isExpanded} keepMounted>
                    <RailRows {...props} />
                </CollapsePanel>
                <span
                    aria-hidden="true"
                    className={cn(
                        'pointer-events-none absolute inset-y-0 left-0 w-px bg-[var(--tools-border)] transition-opacity duration-200 motion-reduce:transition-none',
                        !isExpanded && 'opacity-0',
                    )}
                />
            </div>
        </div>
    );
};

export default React.memo(TurnActivityRail);
