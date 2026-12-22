import { isPerfHudEnabled } from '@/lib/perf/perfFlags';
import { getSafeStorage } from './safeStorage';

export const streamDebugEnabled = (): boolean => getSafeStorage().getItem('pichamber_stream_debug') === '1';

const STREAM_PERF_STORAGE_KEY = 'pichamber_stream_perf';

type PerfCounter = { count: number; total: number; max: number; last: number };

type StreamPerfState = {
    counters: Map<string, PerfCounter>;
    startedAt: number;
    lastUpdatedAt: number;
};

export type StreamPerfSnapshot = {
    enabled: boolean;
    startedAt: number | null;
    lastUpdatedAt: number | null;
    durationMs: number;
    entries: Array<{ metric: string; avg: number } & PerfCounter>;
};

declare global {
    interface Window {
        /** Read by `scripts/profile-*.mjs`. */
        __pichamberStreamPerformance?: {
            setEnabled: (enabled: boolean) => void;
            reset: () => void;
            getSnapshot: () => StreamPerfSnapshot;
        };
    }
}

let enabledByHand = getSafeStorage().getItem(STREAM_PERF_STORAGE_KEY) === '1';
let perfState: StreamPerfState | null = null;

const isStreamPerfWanted = (): boolean => enabledByHand || isPerfHudEnabled();

const newPerfState = (): StreamPerfState => {
    const startedAt = Date.now();
    return { counters: new Map(), startedAt, lastUpdatedAt: startedAt };
};

const record = (metric: string, amount: number): void => {
    if (!isStreamPerfWanted()) return;
    perfState ??= newPerfState();
    const counter = perfState.counters.get(metric) ?? { count: 0, total: 0, max: 0, last: 0 };
    counter.count += 1;
    counter.total += amount;
    counter.max = Math.max(counter.max, amount);
    counter.last = amount;
    perfState.counters.set(metric, counter);
    perfState.lastUpdatedAt = Date.now();
};

export const resetStreamPerf = (): void => {
    if (isStreamPerfWanted()) perfState = newPerfState();
};

const setStreamPerfEnabled = (enabled: boolean): void => {
    enabledByHand = enabled;
    if (enabled) {
        getSafeStorage().setItem(STREAM_PERF_STORAGE_KEY, '1');
        perfState = newPerfState();
        return;
    }
    getSafeStorage().removeItem(STREAM_PERF_STORAGE_KEY);
    if (!isPerfHudEnabled()) perfState = null;
};

const round = (value: number): number => Number(value.toFixed(3));

export const getStreamPerfSnapshot = (): StreamPerfSnapshot => {
    if (!isStreamPerfWanted()) {
        return { enabled: false, startedAt: null, lastUpdatedAt: null, durationMs: 0, entries: [] };
    }
    perfState ??= newPerfState();
    const { counters, startedAt, lastUpdatedAt } = perfState;
    return {
        enabled: true,
        startedAt,
        lastUpdatedAt,
        durationMs: Math.max(0, Date.now() - startedAt),
        entries: [...counters]
            .map(([metric, { count, total, max, last }]) => ({
                metric, count, avg: round(total / count), max: round(max), total: round(total), last: round(last),
            }))
            .sort((a, b) => b.total - a.total || b.count - a.count),
    };
};

export const streamPerfCount = (metric: string, count = 1): void => record(metric, count);

export const streamPerfObserve = record;

export const streamPerfMark = (metric: string): void => {
    if (isStreamPerfWanted()) performance.mark(`pichamber.${metric}`);
};

export const streamPerfMeasure = <T>(metric: string, fn: () => T): T => {
    if (!isStreamPerfWanted()) return fn();
    const start = performance.now();
    try {
        return fn();
    } finally {
        record(metric, performance.now() - start);
    }
};

if (typeof window !== 'undefined') {
    window.__pichamberStreamPerformance = {
        setEnabled: setStreamPerfEnabled,
        reset: resetStreamPerf,
        getSnapshot: getStreamPerfSnapshot,
    };
}
