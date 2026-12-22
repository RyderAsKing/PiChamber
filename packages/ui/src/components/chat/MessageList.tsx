import React from 'react';
import { elementScroll, useVirtualizer as useTanstackVirtualizer, type ReactVirtualizer, type VirtualItem } from '@tanstack/react-virtual';

import FoldedHistoryGate from './components/FoldedHistoryGate';
import { TurnBlock } from './components/TurnBlock';
import { ExtensionRow } from './components/ExtensionRow';
import { HISTORY_FOLD_REVEAL_BATCH, HISTORY_GATE_ESTIMATED_SIZE, nextRevealedOlderCount, revealedCountForTurn, shouldFoldHistoryTurn } from './lib/turns/foldHistoryTurns';
import type { ChatMessageEntry, RenderEntry, SessionActivity, TurnRecord } from './lib/turns/types';
import { useTurnRecords } from './hooks/useTurnRecords';
import { useOlderHistoryDemand } from './hooks/useOlderHistoryDemand';
import { applyCompactionOverlay } from './lib/turns/applyCompactionOverlay';
import { applyRetryOverlay } from './lib/turns/applyRetryOverlay';
import { applyExtensionNoticeOverlay } from './lib/turns/applyExtensionNoticeOverlay';
import { applyBashExecutionOverlay } from './lib/turns/applyBashExecutionOverlay';
import { buildRenderEntries, withLiveParts } from './lib/turns/renderEntries';
import { revealTurnAssistantMessage } from './lib/turns/turnAssistantReveal';
import { claimUserSendAnimations } from '@/lib/userSendAnimation';
import { streamPerfCount, streamPerfMark, streamPerfMeasure } from '@/stores/utils/streamDebug';
import type { PiCompactionInfo } from '@/lib/pi/types';
import { useSessionBashExecutions, useSessionHistoryPagination, useSessionParts, useSessionExtensionNotices, useSessionStreamingMessageId } from '@/sync/sync-context';
import { useUIStore } from '@/stores/useUIStore';
import { isMobileSurfaceRuntime } from '@/lib/runtimeSurface';
import { isMeasurableScrollElement } from './lib/scroll/readyScrollElement';
import { dedupeMessagesById } from './lib/messageListHelpers';

const NO_MESSAGES: ChatMessageEntry[] = [];
const TIMELINE_CACHE_LIMIT = 16;

const sameKeys = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean => {
    if (a === b) return true;
    if (!a || !b) return false;
    if (a.length !== b.length) return false;
    return a.every((key, index) => key === b[index]);
};

// --- History virtualization (@tanstack/react-virtual) ----------------------
// The history list virtualizes with @tanstack/react-virtual on all surfaces:
// its core has bottom anchoring (anchorTo: 'end'), key-stable prepend
// preservation, and native iOS touch/momentum deferral for scroll
// adjustments — the failure modes that historically forced virtua off on
// mobile and required manual prepend compensation on desktop.
// Enable the virtualizer only after the forwarded ScrollShadow node has a
// non-zero clientHeight. A 0×0 first rect leaves getVirtualItems() empty
// while the estimated spacer still occupies the history height, so older
// turns vanish and only the non-virtualized live tail remains visible.
type TanstackVirtualizerInstance = ReactVirtualizer<HTMLDivElement, HTMLDivElement>;

const TANSTACK_ESTIMATED_ENTRY_SIZE = 320;
const TANSTACK_OVERSCAN = 8;
// Touch flings cover more distance between paints than desktop wheels; a
// larger window keeps fast mobile scrolling over mounted rows.
const TANSTACK_MOBILE_OVERSCAN = 16;
const resolveTanstackOverscan = (): number => (
    isMobileSurfaceRuntime() ? TANSTACK_MOBILE_OVERSCAN : TANSTACK_OVERSCAN
);
// Adaptive estimate bounds: only trust the session average once a few rows
// are measured, and keep it inside sane turn-height bounds.
const TANSTACK_ESTIMATE_MIN_SAMPLES = 5;
const TANSTACK_ESTIMATE_MIN = 120;
const TANSTACK_ESTIMATE_MAX = 1200;
// "At bottom" tolerance for resize-adjustment decisions.
const TANSTACK_AT_END_THRESHOLD_PX = 80;

// Quiet-window prepend on mobile: while a touch drag or momentum scroll is
// active, iOS owns the scroll position and ANY geometry change above the
// viewport races against the native animation — a race that compensation
// logic can only lose sometimes. So freshly loaded older history is held
// (data already fetched, store already updated) and inserted into the
// rendered list only once the gesture goes quiet. Safety valves: flush when
// the user gets close to the top (a blank top is worse than a small hop) or
// after MAX_HOLD_MS.
const HISTORY_PREPEND_QUIET_MS = 160;
const HISTORY_PREPEND_MAX_HOLD_MS = 1500;
const HISTORY_PREPEND_NEAR_TOP_VIEWPORTS = 1.5;
const HISTORY_PREPEND_MONITOR_INTERVAL_MS = 90;

// A commit is a deferable prepend when older entries were inserted strictly
// above the known content: the previous first key still exists deeper in the
// list and the tail is unchanged. Anything else renders immediately.
const isPrependAboveCommit = (previous: RenderEntry[], next: RenderEntry[]): boolean => {
    if (previous.length === 0 || next.length <= previous.length) return false;
    if (previous[previous.length - 1]?.key !== next[next.length - 1]?.key) return false;
    const previousFirstKey = previous[0]?.key;
    const insertedIndex = next.findIndex((entry) => entry.key === previousFirstKey);
    return insertedIndex > 0;
};

const tanstackTimelineCache = new Map<string, { keys: readonly string[]; items: VirtualItem[] }>();
const REVEALED_OLDER_TURNS_CACHE_MAX = 32;
const revealedOlderTurnsCache = new Map<string, number>();

const readRevealedOlderTurns = (sessionKey: string): number => {
    return revealedOlderTurnsCache.get(sessionKey) ?? 0;
};

const writeRevealedOlderTurns = (sessionKey: string, value: number): void => {
    if (revealedOlderTurnsCache.size >= REVEALED_OLDER_TURNS_CACHE_MAX && !revealedOlderTurnsCache.has(sessionKey)) {
        const oldest = revealedOlderTurnsCache.keys().next().value;
        if (typeof oldest === 'string') {
            revealedOlderTurnsCache.delete(oldest);
        }
    }
    revealedOlderTurnsCache.set(sessionKey, value);
};

const readTanstackTimelineCache = (sessionKey: string, keys: readonly string[]): VirtualItem[] | undefined => {
    const entry = tanstackTimelineCache.get(sessionKey);
    if (!entry) return undefined;
    if (sameKeys(entry.keys, keys)) return entry.items;
    tanstackTimelineCache.delete(sessionKey);
    return undefined;
};

const writeTanstackTimelineCache = (
    sessionKey: string,
    keys: readonly string[],
    virtualizer: TanstackVirtualizerInstance | null | undefined,
): void => {
    if (!virtualizer || keys.length === 0) return;
    tanstackTimelineCache.delete(sessionKey);
    tanstackTimelineCache.set(sessionKey, { keys: keys.slice(), items: virtualizer.takeSnapshot() });
    while (tanstackTimelineCache.size > TIMELINE_CACHE_LIMIT) {
        const oldest = tanstackTimelineCache.keys().next().value;
        if (typeof oldest !== 'string') break;
        tanstackTimelineCache.delete(oldest);
    }
};

interface MessageListProps {
    sessionKey: string;
    messages: ChatMessageEntry[];
    activity: SessionActivity;
    retryOverlay?: {
        sessionId: string;
        message: string;
        confirmedAt?: number;
        fallbackTimestamp?: number;
    } | null;
    compactionOverlay?: {
        sessionId: string;
        compaction: PiCompactionInfo;
    } | null;
    scrollRef?: React.RefObject<HTMLDivElement | null>;
    directory?: string;
}

export interface MessageListHandle {
    scrollToTurnId: (turnId: string, options?: { behavior?: ScrollBehavior }) => boolean;
    scrollToMessageId: (messageId: string, options?: { behavior?: ScrollBehavior }) => boolean;
}

/** Everything above the last turn. */
type HistoryListProps = {
    entries: RenderEntry[];
    scrollRef?: React.RefObject<HTMLDivElement | null>;
    registerTanstackVirtualizer?: (virtualizer: TanstackVirtualizerInstance | null) => void;
    virtualizerKey: string;
    onLoadOlderHistory: (foldedCount: number) => void;
    onLoadAllHistory: () => void;
};

type RevealViewportSnapshot = {
    top: number;
    height: number;
    anchor: {
        messageId: string;
        offsetTop: number;
    } | null;
};

const HistoryList = React.memo(({ entries, scrollRef, registerTanstackVirtualizer, virtualizerKey, onLoadOlderHistory, onLoadAllHistory }: HistoryListProps) => {
    // --- Quiet-window prepend (mobile) --------------------------------------
    // Gesture tracking for the deferred-prepend decision. Refs only: reading
    // them never re-renders, and the render-phase reconcile below needs them.
    const touchActiveRef = React.useRef(false);
    const lastScrollAtRef = React.useRef(0);
    const holdSinceRef = React.useRef<number | null>(null);
    const deferPrepends = isMobileSurfaceRuntime();

    React.useEffect(() => {
        if (!deferPrepends) return;
        const element = scrollRef?.current;
        if (!element) return;
        const onTouchStart = () => { touchActiveRef.current = true; };
        const onTouchEnd = () => { touchActiveRef.current = false; };
        const onScroll = () => { lastScrollAtRef.current = performance.now(); };
        element.addEventListener('touchstart', onTouchStart, { passive: true });
        element.addEventListener('touchend', onTouchEnd, { passive: true });
        element.addEventListener('touchcancel', onTouchEnd, { passive: true });
        element.addEventListener('scroll', onScroll, { passive: true });
        return () => {
            element.removeEventListener('touchstart', onTouchStart);
            element.removeEventListener('touchend', onTouchEnd);
            element.removeEventListener('touchcancel', onTouchEnd);
            element.removeEventListener('scroll', onScroll);
        };
    }, [deferPrepends, scrollRef]);

    const isGestureActive = React.useCallback(() => (
        touchActiveRef.current
        || performance.now() - lastScrollAtRef.current < HISTORY_PREPEND_QUIET_MS
    ), []);

    const isNearTop = React.useCallback(() => {
        const element = scrollRef?.current;
        if (!element) return true;
        return element.scrollTop < element.clientHeight * HISTORY_PREPEND_NEAR_TOP_VIEWPORTS;
    }, [scrollRef]);

    const [displayEntries, setDisplayEntries] = React.useState(entries);
    // Render-phase reconcile (official derived-state pattern): adopt the new
    // entries immediately unless this commit is a pure prepend-above landing
    // in the middle of an active touch gesture — those wait for quiet.
    let renderEntries = displayEntries;
    if (entries !== displayEntries) {
        const shouldHold = deferPrepends
            && isPrependAboveCommit(displayEntries, entries)
            && isGestureActive()
            && !isNearTop()
            && (holdSinceRef.current === null
                || performance.now() - holdSinceRef.current < HISTORY_PREPEND_MAX_HOLD_MS);
        if (shouldHold) {
            if (holdSinceRef.current === null) holdSinceRef.current = performance.now();
        } else {
            holdSinceRef.current = null;
            setDisplayEntries(entries);
            renderEntries = entries;
        }
    } else if (holdSinceRef.current !== null) {
        holdSinceRef.current = null;
    }

    // While a prepend is held, poll for the quiet window (touch/momentum have
    // no completion event we can await) and flush by re-rendering.
    const [, forceFlushTick] = React.useReducer((tick: number) => tick + 1, 0);
    React.useEffect(() => {
        if (!deferPrepends) return;
        const timer = window.setInterval(() => {
            if (holdSinceRef.current === null) return;
            const expired = performance.now() - holdSinceRef.current >= HISTORY_PREPEND_MAX_HOLD_MS;
            if (!isGestureActive() || isNearTop() || expired) {
                forceFlushTick();
            }
        }, HISTORY_PREPEND_MONITOR_INTERVAL_MS);
        return () => window.clearInterval(timer);
    }, [deferPrepends, isGestureActive, isNearTop]);

    const entriesRef = React.useRef(renderEntries);
    entriesRef.current = renderEntries;
    // Initial-only read: measurement cache restore is a mount-time concern;
    // afterwards the live virtualizer owns measurements.
    const [initialMeasurements] = React.useState(() => (
        readTanstackTimelineCache(virtualizerKey, entries.map((entry) => entry.key))
    ));

    const sizeContainerRef = React.useRef<HTMLDivElement | null>(null);
    // Adaptive estimate: rows this session has actually measured are a far
    // better predictor for the still-unmeasured ones than a fixed constant.
    // Smaller estimate error → smaller anchor corrections when prepended rows
    // measure in → less visible drift. The ref keeps estimateSize's identity
    // stable so updating the average never triggers a global remeasure.
    const estimatedEntrySizeRef = React.useRef(TANSTACK_ESTIMATED_ENTRY_SIZE);
    const [scrollElement, setScrollElement] = React.useState<HTMLDivElement | null>(null);
    React.useLayoutEffect(() => {
        let observer: ResizeObserver | undefined;
        let frame = 0;
        const adopt = (): boolean => {
            const next = scrollRef?.current ?? null;
            if (!isMeasurableScrollElement(next)) return false;
            setScrollElement((previous) => (previous === next ? previous : next));
            return true;
        };

        if (adopt()) return;

        const target = scrollRef?.current;
        if (target) {
            observer = new ResizeObserver(() => {
                if (adopt()) observer?.disconnect();
            });
            observer.observe(target);
        } else if (typeof window !== 'undefined') {
            frame = window.requestAnimationFrame(() => {
                if (adopt()) return;
                const late = scrollRef?.current;
                if (!late) return;
                observer = new ResizeObserver(() => {
                    if (adopt()) observer?.disconnect();
                });
                observer.observe(late);
            });
        }

        return () => {
            if (frame) window.cancelAnimationFrame(frame);
            observer?.disconnect();
        };
    }, [scrollRef, virtualizerKey]);
    const virtualizerReady = isMeasurableScrollElement(scrollElement);
    const tanstackVirtualizer = useTanstackVirtualizer<HTMLDivElement, HTMLDivElement>({
        count: renderEntries.length,
        enabled: virtualizerReady,
        getScrollElement: () => scrollElement,
        estimateSize: (index) => (
            entriesRef.current[index]?.kind === 'history-gate'
                ? HISTORY_GATE_ESTIMATED_SIZE
                : estimatedEntrySizeRef.current
        ),
        overscan: resolveTanstackOverscan(),
        scrollToFn: (offset, options, instance) => {
            // Expose the new total height before core writes an anchor
            // correction so the browser does not clamp the offset to the old
            // height.
            const sizeElement = sizeContainerRef.current;
            if (sizeElement) sizeElement.style.height = `${instance.getTotalSize()}px`;
            elementScroll(offset, options, instance);
        },
        getItemKey: (index) => entriesRef.current[index]?.key ?? `index:${index}`,
        // Bottom-anchored chat semantics: prepending older entries above the
        // viewport must not move what the user is reading, and iOS-specific
        // touch/momentum deferral for those adjustments lives in the core.
        anchorTo: 'end',
        // Never "at the end" by the library's own reckoning: it does not know
        // about the live turn drawn below this list.
        scrollEndThreshold: -1,
        initialOffset: () => Number.MAX_SAFE_INTEGER,
        initialMeasurementsCache: initialMeasurements,
    });
    // Only compensate scroll for rows growing ABOVE the viewport (history
    // remeasures, prepended pages). A row growing inside the viewport —
    // expanding a tool call or thinking block — must grow DOWNWARD naturally;
    // the end-anchored default made it expand upward. At the bottom,
    // app-level auto-follow owns pinning: a second write here would undo it.
    // Ask the element, because the library's own offset is behind it until
    // the next scroll event. (An instance field, not a constructor option.)
    tanstackVirtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
        const element = instance.scrollElement;
        if (element && element.scrollHeight - element.clientHeight - element.scrollTop <= TANSTACK_AT_END_THRESHOLD_PX) return false;
        const firstVisibleIndex = instance.range?.startIndex;
        return firstVisibleIndex !== undefined && item.index < firstVisibleIndex;
    };

    React.useEffect(() => {
        const sizes = tanstackVirtualizer.itemSizeCache;
        if (sizes.size >= TANSTACK_ESTIMATE_MIN_SAMPLES) {
            let total = 0;
            for (const size of sizes.values()) total += size;
            estimatedEntrySizeRef.current = Math.min(
                TANSTACK_ESTIMATE_MAX,
                Math.max(TANSTACK_ESTIMATE_MIN, Math.round(total / sizes.size)),
            );
        }
    });

    React.useEffect(() => {
        if (!virtualizerReady) return;
        registerTanstackVirtualizer?.(tanstackVirtualizer);
        return () => {
            writeTanstackTimelineCache(
                virtualizerKey,
                entriesRef.current.map((entry) => entry.key),
                tanstackVirtualizer,
            );
            registerTanstackVirtualizer?.(null);
        };
    }, [virtualizerReady, registerTanstackVirtualizer, tanstackVirtualizer, virtualizerKey]);

    const renderEntry = (entry: RenderEntry) => {
        if (entry.kind === 'turn') return <TurnBlock turn={entry.turn} />;
        if (entry.kind === 'extension') return <ExtensionRow message={entry.message} />;
        return (
            <FoldedHistoryGate
                foldedCount={entry.turns.length}
                onLoadOlder={() => onLoadOlderHistory(entry.turns.length)}
                onLoadAll={onLoadAllHistory}
            />
        );
    };

    // Until the scroller has a size (its first commit) every row is drawn, in
    // the same tree, so the rows are kept when the virtualizer takes over.
    const rows = virtualizerReady
        ? tanstackVirtualizer.getVirtualItems()
        : renderEntries.map((_, index) => ({ index, start: 0 }));
    // Rendered rows stay in normal flow inside a single offset wrapper (not
    // per-row absolute positioning). The offset MUST be padding, not
    // transform: a transformed ancestor would become the containing block
    // for positioned descendants. Padding only changes when the virtual
    // window shifts — not per scroll frame — so the layout cost is negligible.
    return (
        <div
            ref={sizeContainerRef}
            className="relative w-full"
            style={{ height: virtualizerReady ? tanstackVirtualizer.getTotalSize() : undefined }}
        >
            <div style={{ paddingTop: `${rows[0]?.start ?? 0}px` }}>
                {rows.map(({ index }) => {
                    const entry = renderEntries[index];
                    if (!entry) return null;
                    return (
                        <div
                            key={entry.key}
                            data-index={index}
                            ref={virtualizerReady ? tanstackVirtualizer.measureElement : undefined}
                            data-turn-entry={entry.key}
                        >
                            {renderEntry(entry)}
                        </div>
                    );
                })}
            </div>
        </div>
    );
});

HistoryList.displayName = 'HistoryList';

/** The last turn, with the text of the reply being written as it arrives. */
const LastTurn: React.FC<{
    turn: TurnRecord;
    sessionId: string;
    directory?: string;
    activity: SessionActivity;
}> = ({ turn, sessionId, directory, activity }) => {
    // The turn's own parts stop at the start of the live message. While the
    // connection is unverified no message counts as streaming, but what
    // arrived before stays on screen.
    const messageId = useSessionStreamingMessageId(sessionId);
    const parts = useSessionParts(sessionId, messageId ?? '', directory);
    const revealAll = useUIStore((state) => state.showAllAgentResponses);
    const liveTurn = React.useMemo(
        () => withLiveParts(turn, { messageId, parts, revealAll }),
        [messageId, parts, revealAll, turn],
    );
    return <TurnBlock turn={liveTurn} session={activity} />;
};

const MessageList = React.forwardRef<MessageListHandle, MessageListProps>(({
    sessionKey,
    messages,
    activity,
    retryOverlay = null,
    compactionOverlay = null,
    scrollRef,
    directory,
}, ref) => {
    streamPerfMark('react.message_list_render');
    streamPerfCount('ui.message_list.render');
    const { hasMoreBefore, beforeCursor, loadOlder } = useSessionHistoryPagination(sessionKey);
    // Live-only extension notices render as inline rows. This subscription
    // bypasses the message-record freeze above so a notice that arrives
    // mid-turn shows immediately instead of waiting for the turn to settle.
    const sessionNotices = useSessionExtensionNotices(sessionKey);
    const sessionBashExecutions = useSessionBashExecutions(sessionKey);
    const [revealedOlderCount, setRevealedOlderCount] = React.useState<number>(
        () => readRevealedOlderTurns(sessionKey),
    );
    const pendingRevealViewportRef = React.useRef<RevealViewportSnapshot | null>(null);
    const pendingExpandedTurnScrollRef = React.useRef<string | null>(null);
    const captureRevealViewport = React.useCallback((): RevealViewportSnapshot | null => {
        const container = scrollRef?.current;
        if (!container) return null;

        const containerRect = container.getBoundingClientRect();
        const visibleMessage = Array.from(container.querySelectorAll<HTMLElement>('[data-message-id]'))
            .find((node) => {
                const rect = node.getBoundingClientRect();
                return rect.bottom > containerRect.top + 1;
            });

        return {
            top: container.scrollTop,
            height: container.scrollHeight,
            anchor: visibleMessage?.dataset.messageId
                ? {
                    messageId: visibleMessage.dataset.messageId,
                    offsetTop: visibleMessage.getBoundingClientRect().top - containerRect.top,
                }
                : null,
        };
    }, [scrollRef]);
    const setRevealedOlderTurns = React.useCallback((value: number | ((current: number) => number)) => {
        setRevealedOlderCount((current) => {
            const next = typeof value === 'function' ? value(current) : value;
            writeRevealedOlderTurns(sessionKey, next);
            return next;
        });
    }, [sessionKey]);
    const loadOlderHistory = React.useCallback((foldedCount: number) => {
        pendingRevealViewportRef.current = captureRevealViewport();
        setRevealedOlderTurns((current) => nextRevealedOlderCount(current, foldedCount));
    }, [captureRevealViewport, setRevealedOlderTurns]);
    const loadAllHistory = React.useCallback(() => {
        pendingRevealViewportRef.current = captureRevealViewport();
        // Pages that arrive later stay open too, so scrolling up reads on.
        setRevealedOlderTurns(Number.POSITIVE_INFINITY);
    }, [captureRevealViewport, setRevealedOlderTurns]);
    const revealFoldedTurn = React.useCallback((turnId: string, foldedTurns: readonly TurnRecord[], historyTurnCount: number) => {
        const ordinal = foldedTurns.findIndex((turn) => turn.turnId === turnId);
        if (ordinal < 0) return;
        pendingExpandedTurnScrollRef.current = turnId;
        setRevealedOlderTurns((current) => Math.max(current, revealedCountForTurn(ordinal, historyTurnCount)));
    }, [setRevealedOlderTurns]);
    const baseDisplayMessages = React.useMemo(
        () => streamPerfMeasure('ui.message_list.base_display_ms', () => dedupeMessagesById(messages)),
        [messages],
    );

    const resolveScrollContainer = React.useCallback((): HTMLDivElement | null => {
        if (scrollRef?.current) {
            return scrollRef.current;
        }
        if (typeof document === 'undefined') {
            return null;
        }
        return document.querySelector<HTMLDivElement>('[data-scrollbar="chat"]');
    }, [scrollRef]);

    const displayMessages = React.useMemo(() => streamPerfMeasure('ui.message_list.retry_overlay_ms', () => {
        const withRetry = applyRetryOverlay(baseDisplayMessages, {
            sessionId: retryOverlay?.sessionId ?? null,
            message: retryOverlay?.message ?? 'Quota limit reached. Retrying automatically.',
            confirmedAt: retryOverlay?.confirmedAt,
            fallbackTimestamp: retryOverlay?.fallbackTimestamp ?? 0,
        });
        const withCompaction = applyCompactionOverlay(
            withRetry,
            compactionOverlay?.sessionId ?? null,
            compactionOverlay?.compaction ?? null,
        );
        const withNotices = applyExtensionNoticeOverlay(withCompaction, sessionNotices, sessionKey);
        return applyBashExecutionOverlay(withNotices, sessionBashExecutions, sessionKey);
    }), [baseDisplayMessages, compactionOverlay, retryOverlay, sessionBashExecutions, sessionNotices, sessionKey]);

    const showAllAgentResponses = useUIStore((state) => state.showAllAgentResponses);
    const { projection, staticTurns, streamingTurn } = useTurnRecords(displayMessages, {
        sessionKey,
        revealAll: showAllAgentResponses,
    });
    const lastTurn = streamingTurn;
    const ungroupedMessageIds = projection.ungroupedMessageIds;
    const ungroupedSource = ungroupedMessageIds.size > 0 ? displayMessages : NO_MESSAGES;
    const lastTurnId = lastTurn?.turnId;
    const { before, after } = React.useMemo(
        () => streamPerfMeasure('ui.message_list.render_entries_ms', () => buildRenderEntries({
            earlierTurns: staticTurns,
            lastTurnId,
            messages: ungroupedSource,
            ungroupedMessageIds,
        })),
        [lastTurnId, staticTurns, ungroupedMessageIds, ungroupedSource],
    );

    const historyEntries = React.useMemo<RenderEntry[]>(() => {
        const foldedTurns: TurnRecord[] = [];
        let ordinal = -1;
        const visible = before.filter((entry) => {
            if (entry.kind !== 'turn') return true;
            ordinal += 1;
            if (!shouldFoldHistoryTurn(ordinal, staticTurns.length, revealedOlderCount)) return true;
            foldedTurns.push(entry.turn);
            return false;
        });
        return foldedTurns.length === 0
            ? visible
            : [{ kind: 'history-gate', key: 'history-gate', turns: foldedTurns }, ...visible];
    }, [before, revealedOlderCount, staticTurns.length]);
    const historyGate = historyEntries.find((entry) => entry.kind === 'history-gate');
    // Older turns arrive folded, so they never fill the page: enough of them
    // waiting behind the gate is what ends the demand.
    const foldedTurnCount = historyGate?.kind === 'history-gate' ? historyGate.turns.length : 0;
    useOlderHistoryDemand({
        wanted: hasMoreBefore && foldedTurnCount <= HISTORY_FOLD_REVEAL_BATCH,
        beforeCursor,
        resolveScrollContainer,
        loadOlder,
    });
    React.useLayoutEffect(() => {
        const revealSnapshot = pendingRevealViewportRef.current;
        if (revealSnapshot) {
            pendingRevealViewportRef.current = null;
            const container = scrollRef?.current;
            if (container) {
                const anchor = revealSnapshot.anchor?.messageId
                    ? container.querySelector<HTMLElement>(`[data-message-id="${revealSnapshot.anchor.messageId}"]`)
                    : null;
                if (anchor && revealSnapshot.anchor) {
                    const containerRect = container.getBoundingClientRect();
                    const delta = anchor.getBoundingClientRect().top
                        - containerRect.top
                        - revealSnapshot.anchor.offsetTop;
                    if (delta !== 0) {
                        container.scrollTop += delta;
                    }
                } else {
                    const heightDelta = container.scrollHeight - revealSnapshot.height;
                    if (heightDelta > 0) {
                        container.scrollTop = revealSnapshot.top + heightDelta;
                    } else {
                        container.scrollTop = revealSnapshot.top;
                    }
                }
            }
        }

        const turnId = pendingExpandedTurnScrollRef.current;
        if (!turnId) return;
        pendingExpandedTurnScrollRef.current = null;
        const container = resolveScrollContainer();
        const turnElement = container?.querySelector<HTMLElement>(`[data-turn-id="${turnId}"]`);
        turnElement?.scrollIntoView({ block: 'start' });
    }, [historyEntries, resolveScrollContainer, scrollRef]);
    const tanstackVirtualizerRef = React.useRef<TanstackVirtualizerInstance | null>(null);
    const registerTanstackVirtualizer = React.useCallback((virtualizer: TanstackVirtualizerInstance | null) => {
        tanstackVirtualizerRef.current = virtualizer;
    }, []);

    // A message the person just sent slides in. This runs before its row is
    // drawn, so the row starts hidden instead of flashing first.
    const previousUserIdsRef = React.useRef<string[] | null>(null);
    React.useMemo(() => {
        const previous = previousUserIdsRef.current;
        const userIds = messages.flatMap(({ info }) => (info.role === 'user' ? info.id : []));
        previousUserIdsRef.current = userIds;
        if (previous?.every((id, index) => userIds[index] === id)) {
            claimUserSendAnimations(sessionKey, userIds.slice(previous.length));
        }
    }, [messages, sessionKey]);

    const scrollHistoryIndexIntoView = React.useCallback((index: number) => {
        if (index < 0 || index >= historyEntries.length) {
            return false;
        }

        const virtualizer = tanstackVirtualizerRef.current;
        if (!virtualizer) {
            return false;
        }

        // Smooth scrolling can stop at a stale offset while unmounted,
        // variable-height rows replace estimates with real measurements. Use
        // exact auto-reconciliation; mounted targets still take the smooth DOM
        // path below.
        virtualizer.scrollToIndex(index, { align: 'start', behavior: 'auto' });
        return true;
    }, [historyEntries.length]);

    const scrollMessageElementIntoView = React.useCallback((messageId: string, behavior: ScrollBehavior = 'auto') => {
        const container = resolveScrollContainer();
        if (!container) {
            return false;
        }
        const messageElement = container.querySelector(`[data-message-id="${messageId}"]`);
        if (!messageElement) {
            return false;
        }

        const containerRect = container.getBoundingClientRect();
        const messageRect = messageElement.getBoundingClientRect();
        const offset = 50;
        const top = messageRect.top - containerRect.top + container.scrollTop - offset;
        container.scrollTo({ top, behavior });
        return true;
    }, [resolveScrollContainer]);

    const scheduleDeferredMessageScroll = React.useCallback((
        turnId: string,
        messageId: string,
        behavior: ScrollBehavior,
    ): boolean => {
        if (typeof window === 'undefined') return false;

        // The target turn may itself be folded or outside the virtual window.
        // Retry for a bounded number of frames while the outer list mounts the
        // turn and its local response gate reveals the requested message.
        let attempts = 0;
        const revealAndScroll = () => {
            revealTurnAssistantMessage(turnId, messageId);
            if (scrollMessageElementIntoView(messageId, behavior)) return;
            attempts += 1;
            if (attempts < 60) {
                window.requestAnimationFrame(revealAndScroll);
            }
        };
        window.requestAnimationFrame(revealAndScroll);
        return true;
    }, [scrollMessageElementIntoView]);

    React.useImperativeHandle(ref, (): MessageListHandle => {
        /** Unfolds the turn if needed. Its row, or -1 when the history does not hold it. */
        const revealTurn = (turnId: string): number => {
            const [first] = historyEntries;
            if (first?.kind === 'history-gate') revealFoldedTurn(turnId, first.turns, staticTurns.length);
            return historyEntries.findIndex((entry) => (
                entry.kind === 'turn' ? entry.turn.turnId === turnId
                    : entry.kind === 'history-gate' && entry.turns.some((turn) => turn.turnId === turnId)
            ));
        };
        const scrollToTurnId: MessageListHandle['scrollToTurnId'] = (turnId, { behavior = 'auto' } = {}) => {
            const index = revealTurn(turnId);
            const element = resolveScrollContainer()?.querySelector<HTMLElement>(`[data-turn-id="${turnId}"]`);
            if (!element) return scrollHistoryIndexIntoView(index);
            element.scrollIntoView({ behavior, block: 'start' });
            return true;
        };

        return {
            scrollToTurnId,
            scrollToMessageId: (messageId, { behavior = 'auto' } = {}) => {
                const turnId = projection.messageToTurnId.get(messageId);
                const index = turnId === undefined
                    ? historyEntries.findIndex(({ key }) => key === `msg:${messageId}`)
                    : revealTurn(turnId);
                if (scrollMessageElementIntoView(messageId, behavior)) return true;
                scrollHistoryIndexIntoView(index);
                return turnId !== undefined && scheduleDeferredMessageScroll(turnId, messageId, behavior);
            },
        };
    }, [historyEntries, projection.messageToTurnId, resolveScrollContainer, revealFoldedTurn, scheduleDeferredMessageScroll, scrollHistoryIndexIntoView, scrollMessageElementIntoView, staticTurns.length]);

    return (
        <div className="relative w-full">
            <HistoryList
                entries={historyEntries}
                scrollRef={scrollRef}
                registerTanstackVirtualizer={registerTanstackVirtualizer}
                virtualizerKey={sessionKey}
                onLoadOlderHistory={loadOlderHistory}
                onLoadAllHistory={loadAllHistory}
            />
            {lastTurn ? (
                <LastTurn
                    key={lastTurn.turnId}
                    turn={lastTurn}
                    sessionId={sessionKey}
                    directory={directory}
                    activity={activity}
                />
            ) : null}
            {after.map((entry) => (
                entry.kind === 'extension' ? <ExtensionRow key={entry.key} message={entry.message} /> : null
            ))}
        </div>
    );
});

MessageList.displayName = 'MessageList';

export default React.memo(MessageList);
