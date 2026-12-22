import React from 'react';

import type { PiCompactionInfo } from '@/lib/pi/types';
import { RecentMap } from '@/lib/recentMap';
import { claimUserSendAnimations } from '@/lib/userSendAnimation';
import { streamPerfCount, streamPerfMark, streamPerfMeasure } from '@/stores/utils/streamDebug';
import { useUIStore } from '@/stores/useUIStore';
import {
    useSessionBashExecutions,
    useSessionExtensionNotices,
    useSessionHistoryPagination,
    useSessionParts,
    useSessionStreamingMessageId,
} from '@/sync/sync-context';
import { ExtensionRow } from './components/ExtensionRow';
import { TurnBlock } from './components/TurnBlock';
import { HistoryList, type HistoryListHandle } from './HistoryList';
import { useOlderHistoryDemand } from './hooks/useOlderHistoryDemand';
import { useTurnRecords } from './hooks/useTurnRecords';
import { dedupeMessagesById } from './lib/messageListHelpers';
import { applyBashExecutionOverlay } from './lib/turns/applyBashExecutionOverlay';
import { applyExtensionNoticeOverlay } from './lib/turns/applyExtensionNoticeOverlay';
import { applyStatusOverlay } from './lib/turns/applyStatusOverlay';
import { HISTORY_FOLD_REVEAL_BATCH, nextRevealedOlderCount, revealedCountForTurn, shouldFoldHistoryTurn } from './lib/turns/foldHistoryTurns';
import { buildRenderEntries, withLiveParts } from './lib/turns/renderEntries';
import type { ChatMessageEntry, RenderEntry, SessionActivity, TurnRecord } from './lib/turns/types';

/** The unfolded rows get their real height, and move the others, within this many frames. */
const REAL_HEIGHT_FRAMES = 6;
const NO_MESSAGES: ChatMessageEntry[] = [];

/** How many older turns were unfolded in each session, for coming back to it. */
const unfoldedTurns = new RecentMap<number>(32);

export interface MessageListHandle {
    /** False when the chat does not hold the turn. */
    scrollToTurn: (turnId: string, behavior?: ScrollBehavior) => boolean;
}

/** The last turn, with the text of the reply being written as it arrives. */
const LastTurn: React.FC<{ turn: TurnRecord; sessionId: string; activity: SessionActivity }> = ({ turn, sessionId, activity }) => {
    // The turn's own parts stop at the start of the live message. While the
    // connection is unverified no message counts as streaming, but what
    // arrived before stays on screen.
    const messageId = useSessionStreamingMessageId(sessionId);
    const parts = useSessionParts(sessionId, messageId ?? '');
    const revealAll = useUIStore((state) => state.showAllAgentResponses);
    const liveTurn = React.useMemo(() => withLiveParts(turn, { messageId, parts, revealAll }), [messageId, parts, revealAll, turn]);
    return <TurnBlock turn={liveTurn} session={activity} />;
};

export const MessageList = React.memo(({ ref, sessionId, messages, activity, retry, compaction, container }: {
    ref: React.Ref<MessageListHandle>;
    sessionId: string;
    messages: ChatMessageEntry[];
    activity: SessionActivity;
    retry: { message: string } | null;
    compaction: PiCompactionInfo | null;
    container: HTMLElement | null;
}) => {
    streamPerfMark('react.message_list_render');
    streamPerfCount('ui.message_list.render');
    const { hasMoreBefore, beforeCursor, loadOlder } = useSessionHistoryPagination(sessionId);
    // These two are read here, not with the messages, which stand still while a
    // reply is written: a notice shows as soon as it arrives.
    const notices = useSessionExtensionNotices(sessionId);
    const bashExecutions = useSessionBashExecutions(sessionId);
    const revealAll = useUIStore((state) => state.showAllAgentResponses);

    const drawnMessages = React.useMemo(() => streamPerfMeasure('ui.message_list.overlays_ms', () => {
        const withRetry = applyStatusOverlay(dedupeMessagesById(messages), 'SessionRetry', retry);
        const withCompaction = applyStatusOverlay(withRetry, 'SessionCompaction', compaction, compaction?.completedAt ?? compaction?.startedAt);
        return applyBashExecutionOverlay(applyExtensionNoticeOverlay(withCompaction, notices, sessionId), bashExecutions, sessionId);
    }), [bashExecutions, compaction, messages, notices, retry, sessionId]);

    const { projection: { ungroupedMessageIds }, staticTurns, streamingTurn: lastTurn } = useTurnRecords(drawnMessages, { sessionKey: sessionId, revealAll });
    const ungroupedSource = ungroupedMessageIds.size > 0 ? drawnMessages : NO_MESSAGES;
    const lastTurnId = lastTurn?.turnId;
    const { before, after } = React.useMemo(
        () => streamPerfMeasure('ui.message_list.render_entries_ms', () => buildRenderEntries({
            earlierTurns: staticTurns, lastTurnId, messages: ungroupedSource, ungroupedMessageIds,
        })),
        [lastTurnId, staticTurns, ungroupedMessageIds, ungroupedSource],
    );

    const [unfoldedCount, setUnfoldedCount] = React.useState(() => unfoldedTurns.get(sessionId) ?? 0);
    const { history, foldedTurns } = React.useMemo(() => {
        const folded: TurnRecord[] = [];
        let ordinal = -1;
        const shown = before.filter((entry) => {
            if (entry.kind !== 'turn') return true;
            ordinal += 1;
            if (!shouldFoldHistoryTurn(ordinal, staticTurns.length, unfoldedCount)) return true;
            folded.push(entry.turn);
            return false;
        });
        const gate: RenderEntry[] = folded.length > 0 ? [{ kind: 'history-gate', key: 'history-gate', turns: folded }] : [];
        return { history: folded.length > 0 ? [...gate, ...shown] : shown, foldedTurns: folded };
    }, [before, staticTurns.length, unfoldedCount]);

    // Older turns arrive folded, so they never fill the page: enough of them
    // waiting behind the gate is what ends the demand.
    useOlderHistoryDemand({
        wanted: hasMoreBefore && foldedTurns.length <= HISTORY_FOLD_REVEAL_BATCH,
        beforeCursor,
        container,
        loadOlder,
    });

    /** What to do once the unfolded turns are drawn. */
    const afterUnfold = React.useRef<(() => void) | null>(null);
    const unfold = React.useCallback((count: number, then: (() => void) | null) => {
        unfoldedTurns.set(sessionId, count);
        afterUnfold.current = then;
        setUnfoldedCount(count);
    }, [sessionId]);

    /** Puts the message at the top of the view back where it is now. */
    const keepPlace = React.useCallback(() => {
        const topOf = (element: Element) => element.getBoundingClientRect().top;
        if (!container) return null;
        const { scrollTop, scrollHeight } = container;
        const first = [...container.querySelectorAll<HTMLElement>('[data-message-id]')]
            .find((message) => message.getBoundingClientRect().bottom > topOf(container) + 1);
        const id = first?.dataset.messageId;
        const offset = first ? topOf(first) - topOf(container) : 0;
        let framesLeft = REAL_HEIGHT_FRAMES;
        const putBack = () => {
            const again = container.querySelector(`[data-message-id="${id}"]`);
            container.scrollTop = again
                ? container.scrollTop + topOf(again) - topOf(container) - offset
                : scrollTop + Math.max(0, container.scrollHeight - scrollHeight);
            framesLeft -= 1;
            if (framesLeft > 0) requestAnimationFrame(putBack);
        };
        return putBack;
    }, [container]);
    const loadOlderHistory = React.useCallback(
        () => unfold(nextRevealedOlderCount(unfoldedCount, foldedTurns.length), keepPlace()),
        [foldedTurns.length, keepPlace, unfold, unfoldedCount],
    );
    // Pages that arrive later stay open too, so scrolling up reads on.
    const loadAllHistory = React.useCallback(() => unfold(Number.POSITIVE_INFINITY, keepPlace()), [keepPlace, unfold]);

    // A message the person just sent slides in. This runs before its row is
    // drawn, so the row starts hidden instead of flashing first.
    const knownUserIds = React.useRef<string[] | null>(null);
    React.useMemo(() => {
        const known = knownUserIds.current;
        const userIds = messages.flatMap(({ info }) => (info.role === 'user' ? info.id : []));
        knownUserIds.current = userIds;
        if (known?.every((id, index) => userIds[index] === id)) claimUserSendAnimations(sessionId, userIds.slice(known.length));
    }, [messages, sessionId]);

    const historyRef = React.useRef<HistoryListHandle>(null);
    const scrollToTurn = (turnId: string, behavior: ScrollBehavior = 'auto'): boolean => {
        const ordinal = foldedTurns.findIndex((turn) => turn.turnId === turnId);
        if (ordinal >= 0) {
            unfold(Math.max(unfoldedCount, revealedCountForTurn(ordinal, staticTurns.length)), () => latestScroll.current(turnId, behavior));
            return true;
        }
        const turn = container?.querySelector(`[data-turn-id="${turnId}"]`);
        turn?.scrollIntoView({ behavior, block: 'start' });
        if (turn) return true;
        const index = history.findIndex((entry) => entry.kind === 'turn' && entry.turn.turnId === turnId);
        return index >= 0 && (historyRef.current?.scrollToIndex(index) ?? false);
    };
    const latestScroll = React.useRef(scrollToTurn);
    React.useLayoutEffect(() => { latestScroll.current = scrollToTurn; });
    React.useImperativeHandle(ref, () => ({
        scrollToTurn: (turnId, behavior) => latestScroll.current(turnId, behavior),
    }), []);
    React.useLayoutEffect(() => {
        afterUnfold.current?.();
        afterUnfold.current = null;
    }, [history]);

    return (
        <div className="relative w-full">
            <HistoryList
                ref={historyRef}
                sessionKey={sessionId}
                entries={history}
                container={container}
                onLoadOlder={loadOlderHistory}
                onLoadAll={loadAllHistory}
            />
            {lastTurn ? <LastTurn key={lastTurn.turnId} turn={lastTurn} sessionId={sessionId} activity={activity} /> : null}
            {after.map((entry) => (entry.kind === 'extension' ? <ExtensionRow key={entry.key} message={entry.message} /> : null))}
        </div>
    );
});

MessageList.displayName = 'MessageList';
