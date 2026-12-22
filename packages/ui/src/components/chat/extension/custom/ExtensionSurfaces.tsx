import * as React from 'react';

import { getPiSessionStore } from '@/apps/pi-session-store';
import { focusChatInputIfOrphaned } from '@/components/chat/composer/editor/dom';
import { toast } from '@/components/ui';
import { useDeviceInfo } from '@/lib/device';
import type { PiExtensionSurfaceState } from '@/lib/pi/reducers/customSurfaceReducers';
import { useSessionRunningCommand } from '@/sync/sync-context';
import { InlineSurface } from './InlineSurface';
import { EscButton, RevealButton } from './SurfaceButtons';
import { CellProbe } from './TerminalLines';
import { KEY_BAR_ROWS, LINE_HEIGHT, SCREEN_PAD } from './surfaceDom';
import { closedElsewhere, refreshSurface, reportSurfaceViewport, resetSurfaceViewport } from './surfaceTransport';
import { useSessionSurfaces } from './useSessionSurfaces';

/**
 * Pi `ctx.ui.custom()` surfaces in the chat pane.
 *
 * - Inline surfaces take the composer's place, as Pi swaps its editor for the
 *   component. The chat input stays mounted, hidden, so its draft survives.
 * - Overlays sit where Pi's own layout puts them on a "screen" the size of the
 *   chat pane, so edge-anchored panels use the space beside the chat column on
 *   wide windows and overlap it on narrow ones.
 * - Only an overlay that owns the keyboard dims the pane.
 * - Two or more panels one command opened with `tui.showOverlay` share one
 *   tab stack at the front panel's Pi position; a tab focuses its panel.
 *
 * The daemon renders; the browser draws lines on a fixed cell grid and sends
 * keys. This file has the composer's side, `ExtensionOverlays.tsx` the overlays.
 */

/**
 * Reports this tab's terminal size: inline columns from the composer column,
 * the overlay screen from the whole chat pane. The daemon sizes surfaces for
 * the client that last acted.
 */
const SurfaceSizeProbe: React.FC<{ sessionId: string }> = ({ sessionId }) => {
  const ref = React.useRef<HTMLDivElement | null>(null);
  const probe = React.useRef<HTMLSpanElement | null>(null);
  // Overlays on a touch screen leave room for the key bar under them.
  const reservedRows = useDeviceInfo().hasTouchOnlyPointer ? KEY_BAR_ROWS : 0;

  React.useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const pane = element.closest<HTMLElement>('[data-composer-bound]');
    const measure = () => {
      const cell = (probe.current?.getBoundingClientRect().width ?? 0) / 10;
      if (!(cell > 0) || !pane) return;
      reportSurfaceViewport(sessionId, {
        columns: Math.floor(element.clientWidth / cell),
        screenColumns: Math.floor((pane.clientWidth - 2 * SCREEN_PAD) / cell),
        rows: Math.max(1, Math.floor((pane.clientHeight - 2 * SCREEN_PAD) / LINE_HEIGHT) - reservedRows),
      });
    };
    // The daemon forgets clients once every surface closes.
    resetSurfaceViewport(sessionId);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (pane) observer.observe(pane);
    return () => observer.disconnect();
  }, [sessionId, reservedRows]);

  // Same horizontal inset as the inline card body (border plus px-3).
  // Positioned out of the flow: as a flex item, even at zero height, it
  // would take the composer bar's gap and lift everything above it.
  return (
    <div aria-hidden className="chat-input-column pointer-events-none absolute inset-x-0 top-0 h-0 overflow-hidden">
      <div className="mx-px px-3">
        <div ref={ref} className="relative w-full">
          <CellProbe ref={probe} />
        </div>
      </div>
    </div>
  );
};

/** Asks for full frames when a missed patch left a surface stale. */
const useRefreshStale = (sessionId: string, surfaces: PiExtensionSurfaceState[]): void => {
  const staleIds = surfaces.filter((surface) => surface.stale).map((surface) => surface.surfaceId).join('\u0000');
  React.useEffect(() => {
    if (!staleIds) return;
    for (const surfaceId of staleIds.split('\u0000')) refreshSurface(sessionId, surfaceId);
  }, [sessionId, staleIds]);
};

/**
 * Overlays open but not drawn. One the extension hid stays hidden until the
 * extension shows it. One its own `visible()` rule keeps off this screen
 * gets Show: the session may be waiting on it, and a phone has no wider
 * window to offer.
 */
const UnshownOverlays: React.FC<{ sessionId: string; surfaces: PiExtensionSurfaceState[] }> = ({ sessionId, surfaces }) => {
  // Pi gives keys back to the editor while an overlay is hidden, but input
  // still waits for the running command, so say where messages go.
  const commandRunning = useSessionRunningCommand(sessionId) !== null;
  if (surfaces.length === 0) return null;
  return (
    <div className="chat-input-column mb-2 flex flex-col gap-1">
      {surfaces.map((surface) => (
        <div
          key={surface.surfaceId}
          className="flex items-center justify-between gap-2 rounded-lg bg-[var(--surface-muted)] px-3 py-1"
        >
          <span className="min-w-0 typography-meta text-muted-foreground [text-wrap:pretty]">
            {surface.hidden
              ? `${surface.title} is hidden by the extension.`
              : `${surface.title} is hidden at this screen size.`}
            {commandRunning ? ' New messages wait until it closes.' : null}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            {surface.hidden ? null : <RevealButton sessionId={sessionId} surface={surface} show />}
            <EscButton sessionId={sessionId} surface={surface} />
          </div>
        </div>
      ))}
    </div>
  );
};

/** Says so when another device closes a surface this session showed here. */
const useClosedElsewhereToast = (sessionId: string | null | undefined): void => {
  React.useEffect(() => {
    if (!sessionId) return;
    return getPiSessionStore().subscribeExtensionSurfaceDismissals((dismissal) => {
      if (dismissal.sessionId !== sessionId || !closedElsewhere(dismissal)) return;
      toast.info(`${dismissal.surface.title} was closed on another device.`, {
        id: `extension-surface-closed:${dismissal.surface.surfaceId}`,
      });
    });
  }, [sessionId]);
};

/**
 * Wraps the chat input. While an inline surface is open it takes the
 * composer's place; the input stays mounted (hidden) so its draft, focus
 * history and editor state survive.
 */
export const ExtensionSurfaceComposer: React.FC<{ sessionId: string | null | undefined; children: React.ReactNode }> = ({
  sessionId,
  children,
}) => {
  useClosedElsewhereToast(sessionId);
  const surfaces = useSessionSurfaces(sessionId);
  const inline = surfaces.filter((surface) => surface.mode === 'inline' && !surface.hidden);
  const top = inline.at(-1) ?? null;
  const unshown = surfaces.filter((surface) => (
    surface.mode === 'overlay' && !surface.parentId && (surface.hidden || surface.frame?.visible === false)
  ));
  // The chat input fades back in when an inline surface closes, not when the
  // user switches to a session without one (the input is never remounted).
  const [returning, setReturning] = React.useState(false);
  const [seen, setSeen] = React.useState({ sessionId, hasTop: Boolean(top) });
  if (seen.sessionId !== sessionId || seen.hasTop !== Boolean(top)) {
    setSeen({ sessionId, hasTop: Boolean(top) });
    if (seen.sessionId === sessionId && !top) setReturning(true);
  }

  React.useEffect(() => {
    if (returning) focusChatInputIfOrphaned();
  }, [returning]);

  useRefreshStale(sessionId ?? '', surfaces);

  return (
    <>
      {sessionId && surfaces.length > 0 ? <SurfaceSizeProbe sessionId={sessionId} /> : null}
      {sessionId ? <UnshownOverlays sessionId={sessionId} surfaces={unshown} /> : null}
      {sessionId && top ? <InlineSurface key={top.surfaceId} sessionId={sessionId} surface={top} below={inline.length - 1} /> : null}
      <div
        hidden={Boolean(top)}
        className={returning && !top ? 'pi-surface-fade' : undefined}
        onAnimationEnd={(event) => {
          if (event.target === event.currentTarget) setReturning(false);
        }}
      >
        {children}
      </div>
    </>
  );
};
