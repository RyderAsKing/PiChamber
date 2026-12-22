import React from 'react';

import { isMobileSurfaceRuntime } from '@/lib/runtimeSurface';
import type { RenderEntry } from '../lib/turns/types';

/** Closer to the top than this many views, older rows are needed more than a still scroll. */
export const NEAR_TOP_VIEWS = 1.5;
/** A flick has ended when the chat has not scrolled for this long. Nothing says so by itself, */
const STILL_MS = 160;
/** so it is looked for this often, */
const LOOK_MS = 90;
/** for this long at most. */
const HOLD_MAX_MS = 1500;

/** Whether `next` is `previous` with older rows on top. */
const isPrepend = (previous: RenderEntry[], next: RenderEntry[]): boolean =>
    previous.length > 0 && next.length > previous.length
    && previous.at(-1)?.key === next.at(-1)?.key
    && next.findIndex(({ key }) => key === previous[0].key) > 0;

/**
 * The rows, except that on a phone older ones wait while a finger drags the
 * chat or a flick still moves it. iOS owns the scroll position then, and any
 * change above the view makes it jump.
 */
export const useHeldPrepends = (entries: RenderEntry[], container: HTMLElement | null): RenderEntry[] => {
    const canHold = isMobileSurfaceRuntime();
    const [shown, setShown] = React.useState(entries);
    const gesture = React.useRef({ isTouching: false, scrolledAt: 0 });
    const heldSince = React.useRef<number | null>(null);
    const [, lookAgain] = React.useReducer((count: number) => count + 1, 0);

    React.useEffect(() => {
        if (!canHold || !container) return;
        const listeners = new AbortController();
        const on = (type: string, run: () => void) => container.addEventListener(type, run, { passive: true, signal: listeners.signal });
        const lift = () => { gesture.current.isTouching = false; };
        on('touchstart', () => { gesture.current.isTouching = true; });
        on('touchend', lift);
        on('touchcancel', lift);
        on('scroll', () => { gesture.current.scrolledAt = performance.now(); });
        return () => listeners.abort();
    }, [canHold, container]);

    const isHeld = canHold && container !== null && entries !== shown && isPrepend(shown, entries)
        && (gesture.current.isTouching || performance.now() - gesture.current.scrolledAt < STILL_MS)
        && container.scrollTop >= container.clientHeight * NEAR_TOP_VIEWS
        && (heldSince.current === null || performance.now() - heldSince.current < HOLD_MAX_MS);
    if (isHeld) heldSince.current ??= performance.now();
    else {
        heldSince.current = null;
        if (entries !== shown) setShown(entries);
    }
    React.useEffect(() => {
        if (!isHeld) return;
        const timer = setInterval(lookAgain, LOOK_MS);
        return () => clearInterval(timer);
    }, [isHeld]);

    return isHeld ? shown : entries;
};
