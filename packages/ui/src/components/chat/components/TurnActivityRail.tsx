import React from 'react';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useDeviceInfo } from '@/lib/device';
import { lazyWithChunkRecovery } from '@/lib/chunkLoadRecovery';
import type { ContentChangeReason } from '@/hooks/useChatAutoFollow';
import type { ToolPart as ToolPartType } from '@/lib/chat/types';
import type { ToolPopupContent } from '../message/types';
import type { StreamPhase } from '../message/types';
import type { ChatMessageEntry, TurnActivityRecord, TurnRecord } from '../lib/turns/types';
import { readExtensionNotice } from '../lib/turns/applyExtensionNoticeOverlay';
import { messageCreatedAtById, splitNoticesByAnchors } from '../lib/turns/placeTurnNotices';
import { ExtensionNoticeRow } from '../message/parts/extension/ExtensionNoticeRow';
import {
    ACTIVITY_LOAD_BATCH_SIZE,
    getVisibleTurnActivity,
    INITIAL_VISIBLE_TOOL_COUNT,
} from './turnActivityModel';
import AssistantTextPart from '../message/parts/AssistantTextPart';
import ReasoningPart from '../message/parts/ReasoningPart';
import { StaticToolRow } from '../message/parts/StaticToolRow';
import ToolPart from '../message/parts/ToolPart';
import { ToolRevealOnMount } from '../message/parts/ToolRevealOnMount';
import { FadeInOnReveal } from '../message/FadeInOnReveal';
import { isExpandableTool, normalizeToolName } from '../message/parts/toolRenderUtils';
import { useTurnToolsState } from '../message/useTurnToolsState';
import { areRenderRelevantPartsEqual } from '../message/renderCompare';

const ToolOutputDialog = lazyWithChunkRecovery(() => import('../message/ToolOutputDialog'));

const useActivityPanelPresence = (isExpanded: boolean) => {
    const hasMountedRef = React.useRef(isExpanded);
    const [isVisible, setIsVisible] = React.useState(isExpanded);
    if (isExpanded) {
        hasMountedRef.current = true;
    }

    React.useEffect(() => {
        const reduceMotion = typeof window !== 'undefined'
            && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        let animationFrame: number | undefined;

        if (isExpanded) {
            if (reduceMotion || typeof requestAnimationFrame !== 'function') {
                setIsVisible(true);
            } else {
                animationFrame = requestAnimationFrame(() => setIsVisible(true));
            }
        } else {
            // Keep a previously opened panel mounted after collapse. The grid
            // still animates closed, while reopening reuses settled tool rows
            // instead of remounting and replaying their arrival work.
            setIsVisible(false);
        }

        return () => {
            if (animationFrame !== undefined && typeof cancelAnimationFrame === 'function') {
                cancelAnimationFrame(animationFrame);
            }
        };
    }, [isExpanded]);

    return { isMounted: hasMountedRef.current, isVisible };
};

const resolveActivityStreamPhase = ({
    activity,
    isLiveTurn,
    activeStreamingMessageId,
    activeStreamingPhase,
}: {
    activity: TurnActivityRecord;
    isLiveTurn: boolean;
    activeStreamingMessageId?: string | null;
    activeStreamingPhase?: StreamPhase | null;
}): StreamPhase => {
    if (
        isLiveTurn
        && activeStreamingMessageId
        && activity.messageId === activeStreamingMessageId
    ) {
        return activeStreamingPhase ?? 'streaming';
    }
    return 'completed';
};

type ToolActivityRecord = TurnActivityRecord & {
    kind: 'tool';
    part: ToolPartType;
};

interface TurnToolActivityRowProps {
    activity: ToolActivityRecord;
    animate: boolean;
    isExpanded: boolean;
    isMobile: boolean;
    onContentChange?: (reason?: ContentChangeReason) => void;
    onToggle: (toolId: string) => void;
    onShowPopup: (content: ToolPopupContent) => void;
}

const TurnToolActivityRow = React.memo(({
    activity,
    animate,
    isExpanded,
    isMobile,
    onContentChange,
    onToggle,
    onShowPopup,
}: TurnToolActivityRowProps) => {
    const toolName = normalizeToolName(activity.part.tool);
    const row = isExpandableTool(toolName) ? (
        <ToolPart
            part={activity.part}
            isExpanded={isExpanded}
            onToggle={onToggle}
            isMobile={isMobile}
            alwaysShowActions={isMobile}
            onContentChange={onContentChange}
            onShowPopup={onShowPopup}
            animateTailText={animate}
        />
    ) : (
        <StaticToolRow
            toolName={toolName}
            activity={activity}
            animateTailText={animate}
        />
    );

    return (
        <FadeInOnReveal>
            <ToolRevealOnMount animate={animate}>
                {row}
            </ToolRevealOnMount>
        </FadeInOnReveal>
    );
}, (previous, next) => (
    previous.activity.id === next.activity.id
    && previous.activity.messageId === next.activity.messageId
    && previous.activity.endedAt === next.activity.endedAt
    && areRenderRelevantPartsEqual([previous.activity.part], [next.activity.part])
    && previous.animate === next.animate
    && previous.isExpanded === next.isExpanded
    && previous.isMobile === next.isMobile
    && previous.onContentChange === next.onContentChange
    && previous.onToggle === next.onToggle
    && previous.onShowPopup === next.onShowPopup
));

TurnToolActivityRow.displayName = 'TurnToolActivityRow';

/** A live notice shown among the rail's rows, at the time it arrived. */
const TurnRailNoticeRow = React.memo(({ notice }: { notice: ChatMessageEntry }) => {
    const read = readExtensionNotice(notice);
    if (!read) return null;
    return <ExtensionNoticeRow messageId={notice.info.id} level={read.level} message={read.text} />;
});

TurnRailNoticeRow.displayName = 'TurnRailNoticeRow';

const EMPTY_RAIL_NOTICES: ChatMessageEntry[] = [];

const TurnActivityRail: React.FC<{
    turn: TurnRecord;
    /** Notices placed in the rail by `partitionTurnNotices`, in arrival order. */
    notices?: ChatMessageEntry[];
    isExpanded: boolean;
    isLiveTurn: boolean;
    activeStreamingMessageId?: string | null;
    activeStreamingPhase?: StreamPhase | null;
    onContentChange?: (reason?: ContentChangeReason) => void;
    /** The turn draws its text between tool calls beside its artifacts; the rail keeps the calls only. */
    hideText?: boolean;
}> = ({
    turn,
    notices = EMPTY_RAIL_NOTICES,
    hideText = false,
    isExpanded,
    isLiveTurn,
    activeStreamingMessageId,
    activeStreamingPhase,
    onContentChange,
}) => {
    const { isMobile } = useDeviceInfo();
    const [visibleToolCount, setVisibleToolCount] = React.useState(INITIAL_VISIBLE_TOOL_COUNT);
    const activityPanel = useActivityPanelPresence(isExpanded);
    const onContentChangeRef = React.useRef(onContentChange);
    onContentChangeRef.current = onContentChange;
    const notifyContentChange = React.useCallback((reason?: ContentChangeReason) => {
        onContentChangeRef.current?.(reason);
    }, []);

    const activityParts = turn.activityParts;
    const toolCount = React.useMemo(
        () => activityParts.reduce(
            (count, activity) => count + (activity.kind === 'tool' ? 1 : 0),
            0,
        ),
        [activityParts],
    );
    const visibleActivity = React.useMemo(
        () => getVisibleTurnActivity(activityParts, visibleToolCount),
        [activityParts, visibleToolCount],
    );

    // Splitting over the visible rows keeps a notice older than the hidden
    // "Load earlier" rows at the top of what shows instead of hiding it.
    const noticeSplit = React.useMemo(() => {
        if (notices.length === 0) return null;
        const createdById = messageCreatedAtById(turn.assistantMessages);
        return splitNoticesByAnchors(notices, visibleActivity.activities.map((activity) => ({
            id: activity.id,
            createdAt: createdById.get(activity.messageId),
        })));
    }, [notices, turn.assistantMessages, visibleActivity.activities]);

    const {
        effectiveExpandedTools,
        popupContent,
        handleToggleTool,
        handleShowPopup,
        handlePopupChange,
    } = useTurnToolsState({
        activities: activityParts,
    });

    const toolIds = React.useMemo(
        () => activityParts
            .filter((activity) => activity.kind === 'tool')
            .map((activity) => activity.id),
        [activityParts],
    );
    const arrivalStateRef = React.useRef<{
        turnId: string;
        committed: boolean;
        knownToolIds: Set<string>;
        animatedToolIds: Set<string>;
    }>({
        turnId: turn.turnId,
        committed: false,
        knownToolIds: new Set<string>(),
        animatedToolIds: new Set<string>(),
    });

    if (arrivalStateRef.current.turnId !== turn.turnId) {
        arrivalStateRef.current = {
            turnId: turn.turnId,
            committed: false,
            knownToolIds: new Set<string>(),
            animatedToolIds: new Set<string>(),
        };
    }

    if (isLiveTurn && arrivalStateRef.current.committed) {
        for (const toolId of toolIds) {
            if (!arrivalStateRef.current.knownToolIds.has(toolId)) {
                arrivalStateRef.current.animatedToolIds.add(toolId);
            }
        }
    }

    React.useEffect(() => {
        const state = arrivalStateRef.current;
        for (const toolId of toolIds) {
            state.knownToolIds.add(toolId);
        }
        state.committed = true;
    }, [toolIds]);

    const handleLoadEarlier = React.useCallback(() => {
        setVisibleToolCount((current) => Math.min(toolCount, current + ACTIVITY_LOAD_BATCH_SIZE));
        notifyContentChange('structural');
    }, [notifyContentChange, toolCount]);

    const renderActivity = React.useCallback((activity: TurnActivityRecord): React.ReactNode => {
        const streamPhase = resolveActivityStreamPhase({
            activity,
            isLiveTurn,
            activeStreamingMessageId,
            activeStreamingPhase,
        });
        const animate = arrivalStateRef.current.animatedToolIds.has(activity.id);

        if (activity.kind === 'reasoning') {
            return (
                <ReasoningPart
                    key={activity.id}
                    part={activity.part}
                    messageId={activity.messageId}
                    streamPhase={streamPhase}
                    onContentChange={notifyContentChange}
                    withinActivityRail
                />
            );
        }

        if (activity.kind === 'justification') {
            if (hideText) return null;
            return (
                <AssistantTextPart
                    key={activity.id}
                    part={activity.part}
                    messageId={activity.messageId}
                    streamPhase={streamPhase}
                    onContentChange={notifyContentChange}
                    withinActivityRail
                />
            );
        }

        if (activity.part.type !== 'tool') {
            return null;
        }

        return (
            <TurnToolActivityRow
                key={activity.id}
                activity={activity as ToolActivityRecord}
                animate={animate}
                isExpanded={effectiveExpandedTools.has(activity.id)}
                isMobile={isMobile}
                onContentChange={notifyContentChange}
                onToggle={handleToggleTool}
                onShowPopup={handleShowPopup}
            />
        );
    }, [
        activeStreamingMessageId,
        activeStreamingPhase,
        effectiveExpandedTools,
        handleShowPopup,
        handleToggleTool,
        hideText,
        isLiveTurn,
        isMobile,
        notifyContentChange,
    ]);

    // One flat keyed list: activity rows keep the keys they had without
    // notices, and a notice keeps its key as later rows arrive, so neither
    // remounts when a notice moves from the end to between two rows.
    const activityRows: React.ReactNode[] = [];
    for (const activity of visibleActivity.activities) {
        noticeSplit?.beforeById.get(activity.id)?.forEach((notice) => {
            activityRows.push(<TurnRailNoticeRow key={notice.info.id} notice={notice} />);
        });
        activityRows.push(renderActivity(activity));
    }
    noticeSplit?.trailing.forEach((notice) => {
        activityRows.push(<TurnRailNoticeRow key={notice.info.id} notice={notice} />);
    });

    return (
        <>
            <div className="chat-message-column">
                <div
                    id={`turn-${turn.turnId}-activity`}
                    className="relative min-w-0 pl-[18px]"
                    data-turn-activity-rail="true"
                    data-turn-activity-expanded={isExpanded ? 'true' : 'false'}
                    aria-hidden={!isExpanded}
                >
                    {activityPanel.isMounted ? (
                        <div
                            className={cn(
                                'relative grid origin-top transition-[grid-template-rows,opacity,transform] duration-200 ease-out motion-reduce:transition-none motion-reduce:transform-none',
                                activityPanel.isVisible
                                    ? 'grid-rows-[1fr] translate-y-0 opacity-100'
                                    : 'grid-rows-[0fr] -translate-y-1 opacity-0',
                            )}
                            data-turn-activity-panel="true"
                            data-turn-activity-visible={activityPanel.isVisible ? 'true' : 'false'}
                        >
                            <span
                                aria-hidden="true"
                                className="pointer-events-none absolute bottom-0 -left-[18px] top-0 w-px"
                                style={{ backgroundColor: 'var(--tools-border)' }}
                            />
                            <div className="relative min-h-0 overflow-hidden">
                                {isExpanded && visibleActivity.hiddenToolCount > 0 ? (
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        size="xs"
                                        className="-ml-1.5 mb-0.5 justify-start px-1.5 text-muted-foreground"
                                        aria-label="Load earlier activity"
                                        onClick={handleLoadEarlier}
                                    >
                                        Load earlier activity
                                    </Button>
                                ) : null}
                                <div className="min-w-0 space-y-1" data-chat-activity-list="true">
                                    {activityRows}
                                </div>
                            </div>
                        </div>
                    ) : null}
                </div>
            </div>
            {popupContent.open ? (
                <React.Suspense fallback={null}>
                    <ToolOutputDialog
                        popup={popupContent}
                        onOpenChange={handlePopupChange}
                        isMobile={isMobile}
                    />
                </React.Suspense>
            ) : null}
        </>
    );
};

export default React.memo(TurnActivityRail);
