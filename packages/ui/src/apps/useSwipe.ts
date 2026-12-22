import React from 'react';

import type { PanelSide, PanelSurface } from './panelSurface';

/** Finger movement before a touch counts as a swipe or a scroll, px. */
const DRAG_THRESHOLD = 6;
/** How much more vertical than horizontal a swipe may be. */
const MAX_OFF_AXIS = 1.2;
/** A faster finger decides by its direction, px per ms. */
const FLING_SPEED = 0.18;
/** A slower one by how far open it leaves the panel. */
const SETTLE_OPENNESS = 0.38;

const CONTROLS = 'button, a, input, textarea, select, [contenteditable="true"]';

const keepsTouch = (target: EventTarget | null, surface: HTMLElement, overControls: boolean): boolean => {
  if (!(target instanceof Element)) return false;
  const owner = target.closest(overControls ? '[data-no-drawer-swipe]' : `${CONTROLS}, [data-no-drawer-swipe]`);
  if (owner && surface.contains(owner)) return true;
  for (let node: Element | null = target; node && node !== surface; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth && ['auto', 'scroll'].includes(getComputedStyle(node).overflowX)) return true;
  }
  return false;
};

export interface SwipePanel {
  side: PanelSide;
  isOpen: boolean;
  surface: PanelSurface;
  setOpen: (open: boolean) => void;
}

/**
 * Horizontal swipes on an element drag a side panel open or closed. A touch
 * becomes a swipe or a scroll once, at its first real movement; until then,
 * and for scrolls, the browser handles it. The panel follows the finger and
 * settles where a fling points, or by how far open it was left. A second
 * finger, or the system taking the touch, puts it back.
 */
export const useSwipe = (
  ref: React.RefObject<HTMLElement | null>,
  { enabled = true, overControls = false, panelFor }: {
    enabled?: boolean;
    /** Whether a swipe may start on a button or a field. */
    overControls?: boolean;
    /** The panel a swipe this way moves, if any. */
    panelFor: (direction: PanelSide) => SwipePanel | null;
  },
): void => {
  const panelForRef = React.useRef(panelFor);
  React.useLayoutEffect(() => {
    panelForRef.current = panelFor;
  });

  React.useEffect(() => {
    const element = ref.current;
    if (!element || !enabled) return;

    let start: { x: number; y: number; time: number } | null = null;
    let held: { panel: SwipePanel; width: number } | null = null;

    const letGo = () => {
      const { panel } = held ?? {};
      start = null;
      held = null;
      return panel;
    };
    const cancel = () => {
      const panel = letGo();
      panel?.surface.settle(panel.isOpen);
    };

    /** How far the finger has gone in the direction that opens the panel. */
    const openingTravel = (panel: SwipePanel, touch: Touch) =>
      (touch.clientX - start!.x) * (panel.side === 'left' ? 1 : -1);
    const openness = (touch: Touch) => {
      const { panel, width } = held!;
      return Math.min(1, Math.max(0, (panel.isOpen ? 1 : 0) + openingTravel(panel, touch) / width));
    };

    const onTouchStart = (event: TouchEvent) => {
      cancel();
      if (event.touches.length !== 1 || keepsTouch(event.target, element, overControls)) return;
      const [touch] = event.touches;
      start = { x: touch.clientX, y: touch.clientY, time: Date.now() };
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!start) return;
      if (event.touches.length !== 1) {
        cancel();
        return;
      }
      const [touch] = event.touches;
      if (!held) {
        const dx = touch.clientX - start.x;
        const dy = touch.clientY - start.y;
        if (Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return;
        const isSwipe = Math.abs(dy) <= Math.abs(dx) * MAX_OFF_AXIS;
        const panel = isSwipe ? panelForRef.current(dx > 0 ? 'right' : 'left') : null;
        if (!panel) {
          start = null;
          return;
        }
        held = { panel, width: panel.surface.width() };
        panel.surface.grab();
      }
      if (event.cancelable) event.preventDefault();
      held.panel.surface.follow(openness(touch));
    };

    const onTouchEnd = (event: TouchEvent) => {
      const [touch] = event.changedTouches;
      if (!held || !start || !touch) {
        cancel();
        return;
      }
      if (event.cancelable) event.preventDefault();
      const speed = openingTravel(held.panel, touch) / Math.max(1, Date.now() - start.time);
      const open = Math.abs(speed) > FLING_SPEED ? speed > 0 : openness(touch) > SETTLE_OPENNESS;
      // Before the open state changes: that may end this effect, whose cleanup puts a held panel back.
      const panel = letGo()!;
      panel.surface.settle(open);
      if (open !== panel.isOpen) panel.setOpen(open);
    };

    element.addEventListener('touchstart', onTouchStart, { passive: true });
    element.addEventListener('touchmove', onTouchMove, { passive: false });
    element.addEventListener('touchend', onTouchEnd, { passive: false });
    element.addEventListener('touchcancel', cancel, { passive: true });
    return () => {
      cancel();
      element.removeEventListener('touchstart', onTouchStart);
      element.removeEventListener('touchmove', onTouchMove);
      element.removeEventListener('touchend', onTouchEnd);
      element.removeEventListener('touchcancel', cancel);
    };
  }, [enabled, overControls, ref]);
};
