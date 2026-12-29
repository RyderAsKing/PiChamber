// Live duration readouts (tool runtimes, session activity counters) and the
// paused cadence for streamed content, all on the shared ticker in `@/lib/ticker`.

import React from 'react';

import { useMotionPaused } from '@/hooks/useMotionPaused';
import { subscribeToTicker } from '@/lib/ticker';

export const useDurationTickerNow = (active: boolean, intervalMs: number = 250): number => {
    const [now, setNow] = React.useState(() => Date.now());

    React.useEffect(() => {
        if (!active) {
            return;
        }

        return subscribeToTicker(intervalMs, setNow);
    }, [active, intervalMs]);

    return now;
};

/**
 * Holds a live value still while motion is paused, flushing the newest value
 * every `cadenceMs` of the shared one-second ticker (1 s cadence = every tick,
 * 3 s = every third tick). Outside a pause it passes `value` straight through
 * and owns no timer. A flush only schedules a render; that render adopts the
 * value it was passed, so nested throttled rows flush in the same frame as a
 * parent list and never show the previous frame's value.
 */
export const usePausedThrottledValue = <T,>(value: T, cadenceMs: number): T => {
    const paused = useMotionPaused();
    const heldRef = React.useRef(value);
    const wasPausedRef = React.useRef(paused);
    const flushPendingRef = React.useRef(false);
    const [, forceRender] = React.useReducer((count: number) => count + 1, 0);

    let shown = value;
    if (!paused) {
        wasPausedRef.current = false;
        flushPendingRef.current = false;
        heldRef.current = value;
    } else if (!wasPausedRef.current) {
        // Snapshot the value current at the pause transition (and on a paused mount).
        wasPausedRef.current = true;
        flushPendingRef.current = false;
        heldRef.current = value;
    } else {
        if (flushPendingRef.current) {
            flushPendingRef.current = false;
            heldRef.current = value;
        }
        shown = heldRef.current;
    }

    const ticksPerFlush = Math.max(1, Math.round(cadenceMs / 1000));

    React.useEffect(() => {
        if (!paused) {
            return;
        }

        let ticks = 0;
        let initial = true;
        return subscribeToTicker(1000, () => {
            // subscribeToTicker calls the listener once on subscribe with the baseline.
            if (initial) {
                initial = false;
                return;
            }
            ticks += 1;
            if (ticks < ticksPerFlush) {
                return;
            }
            ticks = 0;
            flushPendingRef.current = true;
            forceRender();
        });
    }, [paused, ticksPerFlush, forceRender]);

    return shown;
};
