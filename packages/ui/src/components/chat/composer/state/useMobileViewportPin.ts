/**
 * Pinning the composer to the visual viewport in mobile browsers.
 *
 * Capacitor has a keyboard choreography that resizes the shell, so the
 * composer stays where it belongs on its own. A mobile browser has nothing of
 * the sort: Safari pans the visual viewport over an unchanged layout instead
 * of shrinking it, so a composer positioned in normal flow ends up partly
 * off-screen or behind the keyboard. This puts it back, on the new-session
 * screen of mobile browsers only: the chat's own focused-field reveal works.
 *
 * A test cannot verify it: it corrects specific WebKit behavior, and every
 * guard marks a case that was observed breaking.
 */

import React from 'react';

import { isCapacitorApp } from '@/lib/platform';

export interface MobileViewportPinOptions {
    isMobile: boolean;
    /** The new-session draft screen is showing. */
    isDraftScreen: boolean;
    /** The composer has focus, i.e. the keyboard is up. */
    isFocused: boolean;
    formRef: React.RefObject<HTMLFormElement | null>;
}

/** Clear every style the pin writes, returning the form to normal flow. */
function releaseForm(form: HTMLFormElement): void {
    form.style.position = '';
    form.style.left = '';
    form.style.width = '';
    form.style.top = '';
    form.style.zIndex = '';
    form.style.background = '';
}

export function useMobileViewportPin({ isMobile, isDraftScreen, isFocused, formRef }: MobileViewportPinOptions): void {
    React.useLayoutEffect(() => {
        if (!isMobile || isCapacitorApp()) return;
        if (!isDraftScreen || !isFocused) return;
        const vv = window.visualViewport;
        const form = formRef.current;
        if (!vv || !form) return;

        // Keep the in-flow horizontal geometry (page paddings) while fixed.
        const rect = form.getBoundingClientRect();
        form.style.position = 'fixed';
        form.style.left = `${Math.floor(rect.left)}px`;
        form.style.width = `${Math.floor(rect.width)}px`;
        form.style.zIndex = '40';
        form.style.background = 'var(--background)';

        // The form no longer takes up room where it was. Its box keeps the
        // same height instead, so the page behind neither moves when the
        // composer is pinned nor centres the heading underneath it.
        const box = form.parentElement;

        // Safari's visualViewport events are unreliable mid keyboard pan (they
        // can simply not fire), so track the pan with a rAF loop instead —
        // cheap math per frame, a style write only when the value changes.
        let lastTop = Number.NaN;
        let lastHeight = Number.NaN;
        let frame = 0;
        const track = () => {
            // iOS standalone (PWA) can serve stale visualViewport metrics after
            // the keyboard rises (full pre-keyboard height, intermittently),
            // parking the form behind the keyboard. When interactive-widget
            // resizes the layout viewport, documentElement.clientHeight is the
            // true above-keyboard bottom — anchor to whichever is smaller. In
            // pan-mode browsers clientHeight stays full height, so the min
            // keeps the visual-viewport anchor there.
            const layoutBottom = document.documentElement.clientHeight;
            const vvBottom = vv.offsetTop + vv.height;
            const height = form.offsetHeight;
            if (box && height !== lastHeight) {
                lastHeight = height;
                box.style.minHeight = `${height}px`;
            }
            const top = Math.max(0, Math.floor(Math.min(vvBottom, layoutBottom) - height));
            if (top !== lastTop) {
                lastTop = top;
                form.style.top = `${top}px`;
            }
            frame = requestAnimationFrame(track);
        };
        track();

        return () => {
            cancelAnimationFrame(frame);
            releaseForm(form);
            if (box) box.style.minHeight = '';
        };
    }, [formRef, isDraftScreen, isFocused, isMobile]);
}
