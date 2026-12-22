import React from 'react';

const MIN_WIDTH = 280;

/**
 * A tablet side panel's width, dragged by its edge and remembered. While the
 * finger is down the width goes straight to the panel's CSS variable; React
 * hears of it at the end.
 */
export function useSidePanelWidth(
  shell: React.RefObject<HTMLElement | null>,
  { side, storageKey, defaultWidth, maxWidth }: {
    side: 'left' | 'right';
    storageKey: string;
    defaultWidth: number;
    maxWidth: number;
  },
) {
  const clamp = (value: number) => Math.min(maxWidth, Math.max(MIN_WIDTH, Math.round(value)));
  const [width, setWidth] = React.useState(() => {
    const stored = Number.parseInt(window.localStorage.getItem(storageKey) ?? '', 10);
    return Number.isFinite(stored) ? clamp(stored) : defaultWidth;
  });
  const [isResizing, setIsResizing] = React.useState(false);
  const drag = React.useRef<{ pointerId: number; startX: number; width: number } | null>(null);

  const onPointerEnd = (event: React.PointerEvent) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    const finalWidth = drag.current.width;
    drag.current = null;
    setIsResizing(false);
    setWidth(finalWidth);
    try {
      window.localStorage.setItem(storageKey, String(finalWidth));
    } catch {
      // Storage may be full or blocked; the width still holds until the app closes.
    }
  };

  const handleProps = {
    onPointerDown: (event: React.PointerEvent) => {
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { pointerId: event.pointerId, startX: event.clientX, width };
      setIsResizing(true);
      event.preventDefault();
    },
    onPointerMove: (event: React.PointerEvent) => {
      if (drag.current?.pointerId !== event.pointerId) return;
      const travel = event.clientX - drag.current.startX;
      drag.current.width = clamp(width + (side === 'left' ? travel : -travel));
      shell.current?.style.setProperty('--oc-side-panel-width', `${drag.current.width}px`);
    },
    onPointerUp: onPointerEnd,
    onPointerCancel: onPointerEnd,
  };

  return { width, isResizing, handleProps };
}
