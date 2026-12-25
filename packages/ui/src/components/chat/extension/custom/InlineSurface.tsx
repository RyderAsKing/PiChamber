import * as React from 'react';

import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { useDeviceInfo } from '@/lib/device';
import type { PiExtensionSurfaceState } from '@/lib/pi/reducers/customSurfaceReducers';
import { cn } from '@/lib/utils';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { abortCurrentOperation } from '@/sync/session-actions';
import { SCREEN_CLASS, useExtensionPaletteStyle } from './extensionPalette';
import { EscButton } from './SurfaceButtons';
import { SurfaceFooter } from './SurfaceFooter';
import { SurfaceKeyBar } from './SurfaceKeyBar';
import { CellProbe, TerminalLines } from './TerminalLines';
import { LINE_HEIGHT, SCREEN_PAD } from './surfaceDom';
import { fitScale, useBoxMetrics } from './useFitScale';

/** Horizontal padding of the inline card body (px-3 on each side). */
const INLINE_PAD_X = 24;

/** An agent turn is running (a command running on its own is not one: Stop cannot end it). */
const useSessionBusy = (sessionId: string): boolean => usePiSessionSnapshot(
  (state) => {
    const session = state.reducer.bySession.get(sessionId);
    return (session?.lifecycle === 'busy' && !session.runningCommand) || session?.lifecycle === 'retry';
  },
  Object.is,
  `session:${sessionId}`,
  sessionId,
);

/** Whether a box's content is taller than the box, so it scrolls. */
const useScrollsVertically = (ref: React.RefObject<HTMLElement | null>): boolean => {
  const [scrolls, setScrolls] = React.useState(false);
  React.useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const check = () => setScrolls(element.scrollHeight > element.clientHeight + 1);
    check();
    const observer = new ResizeObserver(check);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => observer.disconnect();
  }, [ref]);
  return scrolls;
};

/**
 * The tallest an inline card's body may grow: the chat pane less the card's
 * header and footer and the column's bottom padding. Extensions size
 * themselves to the terminal height the size probe reports (the pane, as Pi
 * reports the whole terminal), so anything that fits that fits here; only
 * taller content scrolls. `undefined` until measured.
 */
const useInlineBodyMaxHeight = (
  card: React.RefObject<HTMLElement | null>,
  body: React.RefObject<HTMLElement | null>,
): number | undefined => {
  const [maxHeight, setMaxHeight] = React.useState<number | undefined>(undefined);
  React.useLayoutEffect(() => {
    const cardElement = card.current;
    const bodyElement = body.current;
    const pane = cardElement?.closest<HTMLElement>('[data-composer-bound]');
    if (!cardElement || !bodyElement || !pane) return;
    const measure = () => {
      const chrome = cardElement.offsetHeight - bodyElement.offsetHeight;
      const column = cardElement.parentElement;
      const bottom = column ? Number.parseFloat(getComputedStyle(column).paddingBottom) || 0 : 0;
      setMaxHeight(Math.max(4 * LINE_HEIGHT, Math.floor(pane.clientHeight - chrome - bottom - SCREEN_PAD)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    observer.observe(cardElement);
    return () => observer.disconnect();
  }, [card, body]);
  return maxHeight;
};

/** A surface in the composer's place, as a card with the extension's name, Esc, and its footer. */
export const InlineSurface: React.FC<{ sessionId: string; surface: PiExtensionSurfaceState; below: number }> = ({
  sessionId,
  surface,
  below,
}) => {
  const busy = useSessionBusy(sessionId);
  const { hasTouchOnlyPointer } = useDeviceInfo();
  const paletteStyle = useExtensionPaletteStyle();
  const card = React.useRef<HTMLDivElement | null>(null);
  const body = React.useRef<HTMLDivElement | null>(null);
  const probe = React.useRef<HTMLSpanElement | null>(null);
  const bodyMaxHeight = useInlineBodyMaxHeight(card, body);
  const scrolls = useScrollsVertically(body);
  // Drawn for a wider device that is driving the size: shrink to fit.
  const metrics = useBoxMetrics(body, probe);
  const scale = metrics.cell > 0 && surface.frame
    ? fitScale({ width: surface.frame.columns * metrics.cell }, { width: metrics.width - INLINE_PAD_X })
    : 1;
  return (
    <div className="chat-input-column pb-3">
      <div
        ref={card}
        role="dialog"
        aria-label={`Extension: ${surface.title}`}
        className="pi-surface-rise overflow-hidden rounded-xl border border-border/80 bg-card shadow-md"
        style={paletteStyle}
      >
        <div className="flex items-center justify-between gap-2 border-b border-border/40 px-3 py-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <Icon name="plug-2" className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="shrink-0 typography-ui-label font-medium text-foreground">{surface.title}</span>
            {surface.blocked?.message ? (
              <span className="truncate typography-meta text-muted-foreground">{surface.blocked.message}</span>
            ) : null}
            {below > 0 ? (
              <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 typography-micro text-muted-foreground">
                {below === 1 ? '1 more below' : `${below} more below`}
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {busy ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="gap-1 text-muted-foreground hover:text-foreground"
                onClick={() => abortCurrentOperation(sessionId)}
              >
                <Icon name="stop" className="size-3.5" />
                Stop
              </Button>
            ) : null}
            <EscButton sessionId={sessionId} surface={surface} />
          </div>
        </div>
        <div
          ref={body}
          className={cn('relative overflow-auto px-3 py-2', paletteStyle && SCREEN_CLASS)}
          style={{ maxHeight: bodyMaxHeight ?? '60vh' }}
        >
          <TerminalLines sessionId={sessionId} surface={surface} nativeTouchScroll={scrolls} scale={scale} zoomSelf />
          <CellProbe ref={probe} />
        </div>
        {hasTouchOnlyPointer && surface.capturing ? (
          <SurfaceKeyBar sessionId={sessionId} surfaceId={surface.surfaceId} className="border-t border-border/40 px-3 py-1.5" />
        ) : (
          <SurfaceFooter sessionId={sessionId} surface={surface} />
        )}
      </div>
    </div>
  );
};
