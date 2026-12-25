import React from 'react';
import { cn } from '@/lib/utils';

interface ResizeHandleProps {
  /** The edge of its panel the handle sits on. */
  edge: 'left' | 'right';
  label: string;
  width: number;
  clamp: (width: number) => number;
  /** Every new width while dragging. Write it to the element: rendering the panel for each pointer move would not keep up. */
  onDrag: (width: number) => void;
  /** The drag began (true) or ended (false). */
  onActive: (active: boolean) => void;
  /** The width it was let go at. */
  onEnd: (width: number) => void;
}

/**
 * The edge a side panel is resized by. The whole window follows the pointer,
 * so a release over an iframe or outside the window still ends the drag.
 */
export const ResizeHandle: React.FC<ResizeHandleProps> = ({ edge, label, width, clamp, onDrag, onActive, onEnd }) => {
  const [active, setActive] = React.useState(false);
  const stopRef = React.useRef<(() => void) | null>(null);
  React.useEffect(() => () => stopRef.current?.(), []);

  const start = (event: React.PointerEvent) => {
    event.preventDefault();
    stopRef.current?.();
    const { pointerId, clientX } = event;
    const listeners = new AbortController();
    let next = width;
    const setDragging = (dragging: boolean) => {
      setActive(dragging);
      onActive(dragging);
      document.documentElement.style.cursor = dragging ? 'col-resize' : '';
    };
    const stop = () => {
      if (listeners.signal.aborted) return;
      listeners.abort();
      stopRef.current = null;
      setDragging(false);
      onEnd(next);
    };
    const on = (type: string, handle: (event: PointerEvent) => void) => window.addEventListener(type, (raw) => {
      if ((raw as PointerEvent).pointerId === pointerId) handle(raw as PointerEvent);
    }, { signal: listeners.signal });
    on('pointermove', (move) => {
      const moved = clamp(width + (edge === 'right' ? 1 : -1) * (move.clientX - clientX));
      if (moved === next) return;
      next = moved;
      onDrag(next);
    });
    on('pointerup', stop);
    on('pointercancel', stop);
    window.addEventListener('blur', stop, { signal: listeners.signal });
    stopRef.current = stop;
    setDragging(true);
  };

  return (
    <div
      className={cn(
        'absolute top-0 z-50 h-full w-[3px] touch-none cursor-col-resize transition-colors hover:bg-[var(--interactive-border)]/80',
        edge === 'right' ? 'right-0' : 'left-0',
        active && 'bg-[var(--interactive-border)]',
      )}
      onPointerDown={start}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
    />
  );
};
