import * as React from 'react';

import { focusChatInputIfOrphaned } from '@/components/chat/composer/editor/dom';
import type { PiExtensionSurfaceState } from '@/lib/pi/reducers/customSurfaceReducers';
import { focusSurfaceElement } from './surfaceDom';

/**
 * Which overlay gets the keys, and keeping the browser's focus on it.
 *
 * - One that captures input owns the keyboard, as in Pi: the chat input gets
 *   no keys until it closes. Other code focuses the composer on its own
 *   (after a send, on session switch), so focus that lands elsewhere in this
 *   session's pane is handed back.
 * - One that took focus itself (`handle.focus()`, as a side chat does) gets
 *   the keys too, but only until the user clicks somewhere else in the pane.
 *
 * Focus outside the pane (sidebar, dialogs) is left alone, and so is an
 * extension dialog in the pane's prompt dock: the overlay's own code may be
 * waiting on it, and the dialog hands the focus back when it goes. The composer
 * gets the focus once the last overlay closes or lets go.
 */
export const useOverlayKeyboard = (
  layerRef: React.RefObject<HTMLElement | null>,
  overlays: PiExtensionSurfaceState[],
): { ownerId: string | null; owns: boolean } => {
  const capturing = overlays.filter((surface) => surface.capturing);
  const owns = capturing.length > 0;
  const owner = owns
    ? capturing.find((surface) => surface.focused) ?? capturing.at(-1)
    : overlays.find((surface) => surface.focused);
  const ownerId = owner?.surfaceId ?? null;

  const lastOwner = React.useRef<string | null>(null);
  React.useEffect(() => {
    const previous = lastOwner.current;
    lastOwner.current = ownerId;
    if (ownerId || !previous) return;
    // Still shown but unfocused, it takes no keys: leave it for the composer.
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.getAttribute('data-extension-surface') === previous) active.blur();
    focusChatInputIfOrphaned();
  }, [ownerId]);

  React.useEffect(() => {
    const layer = layerRef.current;
    const pane = layer?.closest<HTMLElement>('[data-composer-bound]');
    if (!ownerId || !layer || !pane) return;
    let userMovedFocus = false;
    const claim = () => {
      // A keyboard user arrowing through a tab stack keeps the tab.
      if (document.activeElement?.closest('[data-extension-prompt-dock], [data-extension-tabs]')) return;
      focusSurfaceElement(ownerId);
    };
    const onFocusIn = ({ target }: FocusEvent) => {
      if (!userMovedFocus && target instanceof Node && pane.contains(target) && !layer.contains(target)) claim();
    };
    const onPointerDown = ({ target }: PointerEvent) => {
      if (!owns && target instanceof Node && !layer.contains(target)) userMovedFocus = true;
    };
    const frame = owns ? requestAnimationFrame(claim) : 0;
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [layerRef, ownerId, owns]);

  return { ownerId, owns };
};
