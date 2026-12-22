import React from 'react';
import { elementScroll, useVirtualizer, type ReactVirtualizer, type VirtualItem } from '@tanstack/react-virtual';

import { RecentMap } from '@/lib/recentMap';
import { isMobileSurfaceRuntime } from '@/lib/runtimeSurface';
import { ExtensionRow } from './components/ExtensionRow';
import FoldedHistoryGate from './components/FoldedHistoryGate';
import { TurnBlock } from './components/TurnBlock';
import { useHeldPrepends } from './hooks/useHeldPrepends';
import { HISTORY_GATE_ESTIMATED_SIZE } from './lib/turns/foldHistoryTurns';
import type { RenderEntry } from './lib/turns/types';

const FIRST_ESTIMATE_PX = 320;
/** The average height of the rows measured so far predicts the others once there are this many, within limits. */
const SAMPLES_FOR_ESTIMATE = 5;
const clampEstimate = (height: number) => Math.min(1200, Math.max(120, Math.round(height)));
const AT_END_PX = 80;

/** Row heights of sessions left lately, so that they open at their real height. */
const measuredRows = new RecentMap<{ keys: string[]; items: VirtualItem[] }>(16);

/**
 * The chat's scroller once it has a height. A virtualizer told of one without
 * a height draws no rows, but still takes up the space of all of them.
 */
const useSizedScroller = (container: HTMLElement | null): HTMLElement | null => {
    const [sized, setSized] = React.useState<HTMLElement | null>(null);
    React.useLayoutEffect(() => {
        if (!container) return;
        if (container.clientHeight > 0) return setSized(container);
        const sizes = new ResizeObserver(() => {
            if (container.clientHeight === 0) return;
            sizes.disconnect();
            setSized(container);
        });
        sizes.observe(container);
        return () => sizes.disconnect();
    }, [container]);
    return sized && sized === container && sized.clientHeight > 0 ? sized : null;
};

export type HistoryListHandle = { scrollToIndex: (index: number) => boolean };

/** Everything above the last turn, with only the rows near the view drawn. */
export const HistoryList = React.memo(({ ref, sessionKey, entries, container, onLoadOlder, onLoadAll }: {
    ref: React.Ref<HistoryListHandle>;
    sessionKey: string;
    entries: RenderEntry[];
    container: HTMLElement | null;
    onLoadOlder: () => void;
    onLoadAll: () => void;
}) => {
    const rows = useHeldPrepends(entries, container);
    const rowsRef = React.useRef(rows);
    rowsRef.current = rows;
    const scroller = useSizedScroller(container);
    const sizeRef = React.useRef<HTMLDivElement | null>(null);
    const estimateRef = React.useRef(FIRST_ESTIMATE_PX);
    // A row keeps the estimate it got first. The list is laid out again on each
    // render, and a new estimate for the rows above would move what is read.
    const [estimates] = React.useState(() => new Map<string, number>());
    const estimateOf = ({ key, kind }: RenderEntry) => {
        const estimate = kind === 'history-gate' ? HISTORY_GATE_ESTIMATED_SIZE : estimates.get(key) ?? estimateRef.current;
        estimates.set(key, estimate);
        return estimate;
    };
    const [rememberedRows] = React.useState(() => {
        const known = measuredRows.get(sessionKey);
        return known && known.keys.length === entries.length && entries.every(({ key }, index) => key === known.keys[index]) ? known.items : undefined;
    });

    const virtualizer = useVirtualizer<HTMLElement, HTMLDivElement>({
        count: rows.length,
        enabled: scroller !== null,
        getScrollElement: () => scroller,
        estimateSize: (index) => estimateOf(rowsRef.current[index]),
        // A flick of the finger covers more rows between frames than a wheel does.
        overscan: isMobileSurfaceRuntime() ? 16 : 8,
        scrollToFn: (offset, options, instance) => {
            // The browser would cut a corrected position off at the old height.
            if (sizeRef.current) sizeRef.current.style.height = `${instance.getTotalSize()}px`;
            elementScroll(offset, options, instance);
        },
        getItemKey: (index) => rowsRef.current[index]?.key ?? `index:${index}`,
        // Older rows added above the view must not move what is being read.
        anchorTo: 'end',
        // Never "at the end" by the library's own reckoning: it does not know
        // about the last turn drawn below this list.
        scrollEndThreshold: -1,
        initialOffset: () => Number.MAX_SAFE_INTEGER,
        initialMeasurementsCache: rememberedRows,
    });
    // Only a row that grows above the view moves the scroll position with it; one
    // inside the view, such as a tool being opened, grows downward. At the end
    // the chat itself follows, and a second write here would undo that. The
    // element is asked, because the library's own offset is behind it until the
    // next scroll event. (An instance field, not an option.)
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, { scrollElement, range }) => {
        const isAtEnd = scrollElement !== null
            && scrollElement.scrollHeight - scrollElement.clientHeight - scrollElement.scrollTop <= AT_END_PX;
        return !isAtEnd && range !== null && item.index < range.startIndex;
    };

    React.useEffect(() => {
        const heights = [...virtualizer.itemSizeCache.values()];
        if (heights.length < SAMPLES_FOR_ESTIMATE) return;
        estimateRef.current = clampEstimate(heights.reduce((sum, height) => sum + height, 0) / heights.length);
    });

    const latestVirtualizer = React.useRef<ReactVirtualizer<HTMLElement, HTMLDivElement> | null>(null);
    React.useEffect(() => {
        if (!scroller) return;
        latestVirtualizer.current = virtualizer;
        return () => {
            latestVirtualizer.current = null;
            const keys = rowsRef.current.map(({ key }) => key);
            if (keys.length > 0) measuredRows.set(sessionKey, { keys, items: virtualizer.takeSnapshot() });
        };
    }, [scroller, sessionKey, virtualizer]);
    React.useImperativeHandle(ref, () => ({
        scrollToIndex: (index) => {
            // Not smooth: that can stop short while rows on the way replace their estimated height.
            latestVirtualizer.current?.scrollToIndex(index, { align: 'start', behavior: 'auto' });
            return latestVirtualizer.current !== null;
        },
    }), []);

    // Until the scroller has a height every row is drawn, in the same tree, so
    // the rows are kept when the virtualizer takes over.
    const drawn = scroller ? virtualizer.getVirtualItems() : rows.map((_, index) => ({ index, start: 0 }));
    return (
        <div ref={sizeRef} className="relative w-full" style={{ height: scroller ? virtualizer.getTotalSize() : undefined }}>
            {/* Padding, not a transform, which would hold positioned elements inside it. */}
            <div style={{ paddingTop: drawn[0]?.start ?? 0 }}>
                {drawn.map(({ index }) => {
                    const entry = rows[index];
                    return entry ? (
                        <div key={entry.key} data-index={index} ref={scroller ? virtualizer.measureElement : undefined} data-turn-entry={entry.key}>
                            {entry.kind === 'turn' ? <TurnBlock turn={entry.turn} />
                                : entry.kind === 'extension' ? <ExtensionRow message={entry.message} />
                                    : <FoldedHistoryGate foldedCount={entry.turns.length} onLoadOlder={onLoadOlder} onLoadAll={onLoadAll} />}
                        </div>
                    ) : null;
                })}
            </div>
        </div>
    );
});

HistoryList.displayName = 'HistoryList';
