import * as React from 'react';

import { useDeviceInfo } from '@/lib/device';
import type { PiExtensionSurfaceState } from '@/lib/pi/reducers/customSurfaceReducers';
import { cn } from '@/lib/utils';
import { OverlayBox, OverlayStack } from './OverlayStack';
import {
  NO_STACK_ANCHORS,
  OVERLAY_FRAME,
  OVERLAY_SURFACE,
  groupPanels,
  isShownOverlay,
  layoutOf,
  nextStackAnchors,
  placementStyle,
  titleTabSpot,
} from './overlayStacks';
import { EscButton, RevealButton } from './SurfaceButtons';
import { SurfaceKeyBar } from './SurfaceKeyBar';
import { CellProbe } from './TerminalLines';
import { KEY_BAR_ROWS, LINE_HEIGHT, MONO, SCREEN_PAD, focusSurfaceElement } from './surfaceDom';
import { claimSurfaceSize } from './surfaceTransport';
import { fitScale, useBoxMetrics } from './useFitScale';
import { useOverlayKeyboard } from './useOverlayKeyboard';
import { useSessionSurfaceMap, useSessionSurfaces } from './useSessionSurfaces';

/** Px the title tab needs beside a box, less the screen's own inset. */
const TITLE_TAB_SPACE = 28 - SCREEN_PAD;

/**
 * Overlays that just stopped showing, kept mounted for their exit animation.
 * A panel leaving a stack goes without one: animating it at its own Pi
 * position would flash it somewhere it was never drawn.
 */
const useLeaving = (overlays: PiExtensionSurfaceState[], stackedIds: ReadonlySet<string>) => {
  const [previous, setPrevious] = React.useState({ overlays, stackedIds });
  const [leaving, setLeaving] = React.useState<PiExtensionSurfaceState[]>([]);
  if (previous.overlays !== overlays) {
    const ids = new Set(overlays.map((surface) => surface.surfaceId));
    setPrevious({ overlays, stackedIds });
    setLeaving([
      ...leaving.filter(({ surfaceId }) => !ids.has(surfaceId)),
      ...previous.overlays.filter(({ surfaceId }) => !ids.has(surfaceId) && !previous.stackedIds.has(surfaceId)),
    ]);
  }
  const finish = (surfaceId: string) => setLeaving((list) => list.filter((surface) => surface.surfaceId !== surfaceId));
  return { leaving, finish };
};

/**
 * Overlays on the chat pane, placed by the daemon with Pi's overlay layout.
 * Render inside the `[data-composer-bound]` pane, which must be positioned.
 */
export const ExtensionSurfaceOverlays: React.FC<{ sessionId: string | null | undefined }> = ({ sessionId }) => {
  const surfaceMap = useSessionSurfaceMap(sessionId);
  const surfaces = useSessionSurfaces(sessionId);
  const overlays = React.useMemo(() => surfaces.filter(isShownOverlay), [surfaces]);
  const groups = React.useMemo(() => groupPanels(overlays, [...(surfaceMap?.keys() ?? [])]), [overlays, surfaceMap]);
  const [savedAnchors, setAnchors] = React.useState(NO_STACK_ANCHORS);
  const anchors = nextStackAnchors(savedAnchors, groups);
  if (anchors !== savedAnchors) setAnchors(anchors);
  // Two or more panels make a stack; a stack keeps its spot down to one.
  const stacks = groups.flatMap((group) => {
    const anchor = anchors.get(group.parentId);
    return anchor ? [{ ...group, anchor }] : [];
  });
  const { leaving, finish } = useLeaving(overlays, new Set(stacks.flatMap(({ members }) => members.map(({ surfaceId }) => surfaceId))));

  const layerRef = React.useRef<HTMLDivElement | null>(null);
  const { ownerId, owns } = useOverlayKeyboard(layerRef, overlays);
  const { hasTouchOnlyPointer } = useDeviceInfo();
  // An overlay laid out on a bigger screen than this pane (another device
  // drives the size) is drawn smaller, whole, instead of cropped.
  const screenRef = React.useRef<HTMLDivElement | null>(null);
  const probeRef = React.useRef<HTMLSpanElement | null>(null);
  const isShown = overlays.length > 0 || leaving.length > 0;
  const screen = useBoxMetrics(screenRef, probeRef, isShown);
  if (!sessionId || !isShown) return null;

  const heightOf = (surface: PiExtensionSurfaceState) => layoutOf(surface).height * LINE_HEIGHT + 2 * OVERLAY_FRAME;
  const scaleOf = (surface: PiExtensionSurfaceState): number => (screen.cell > 0
    ? fitScale({ width: layoutOf(surface).width * screen.cell + 2 * OVERLAY_FRAME, height: heightOf(surface) }, screen)
    : 1);
  const giveKeysBack = () => {
    if (owns && ownerId) focusSurfaceElement(ownerId);
  };
  // The key bar types to the overlay that has the keys. Title tabs stay
  // clear of it at the bottom of the pane.
  const keyBarFor = hasTouchOnlyPointer ? ownerId : null;
  const tabScreenHeight = screen.height - (keyBarFor ? KEY_BAR_ROWS * LINE_HEIGHT : 0);

  const single = (surface: PiExtensionSurfaceState, isLeaving: boolean) => {
    const spot = titleTabSpot({
      top: layoutOf(surface).row * LINE_HEIGHT,
      layoutHeight: heightOf(surface),
      height: heightOf(surface) * scaleOf(surface),
    }, tabScreenHeight, TITLE_TAB_SPACE);
    return (
      <div
        key={surface.surfaceId}
        role="dialog"
        aria-label={`Extension: ${surface.title}`}
        aria-hidden={isLeaving || undefined}
        className={cn('absolute', MONO, isLeaving ? 'pi-surface-out pointer-events-none' : 'pi-surface-pop pointer-events-auto')}
        style={placementStyle(layoutOf(surface))}
        onAnimationEnd={(event) => {
          if (isLeaving && event.target === event.currentTarget) finish(surface.surfaceId);
        }}
      >
        {/* Only the command's own overlay has a title tab: closing it closes
            the panels it opened with tui.showOverlay, and Pi draws no chrome
            around those. */}
        {surface.parentId ? null : (
          <div
            className={cn(
              'absolute flex items-center gap-0.5 rounded-md bg-card pl-2 font-sans',
              // "Inside" is for a box as tall as the pane: over its own top corner.
              { above: 'right-0 -top-7', below: 'right-0 -bottom-7', inside: 'right-1 top-1 z-10 shadow-sm' }[spot],
            )}
          >
            <span className="typography-micro text-muted-foreground">{surface.title}</span>
            {surface.revealed ? <RevealButton sessionId={sessionId} surface={surface} show={false} /> : null}
            <EscButton sessionId={sessionId} surface={surface} />
          </div>
        )}
        <OverlayBox sessionId={sessionId} surface={surface} scale={scaleOf(surface)} />
      </div>
    );
  };

  return (
    <div ref={layerRef} className="pointer-events-none absolute inset-0 z-30">
      {/* Pi draws overlays without dimming (a terminal cannot). Here one that
          owns the keyboard dims the pane, since the chat is not usable until
          it closes. A click outside hands focus back to it and makes this tab
          set the size: on a device narrower than the one drawing the overlay,
          the overlay then redraws to fit (or shows its notice). */}
      {owns ? (
        <div
          aria-hidden
          className="pi-surface-fade pointer-events-auto absolute inset-0 bg-background/60"
          onMouseDown={(event) => {
            event.preventDefault();
            claimSurfaceSize(sessionId);
            giveKeysBack();
          }}
        />
      ) : null}
      <div className="absolute inset-0" style={{ padding: SCREEN_PAD }}>
        <div ref={screenRef} className="relative h-full">
          <CellProbe ref={probeRef} />
          {overlays.map((surface) => {
            const stack = stacks.find(({ members }) => members.includes(surface));
            if (!stack) return single(surface, false);
            // A stack draws once, where its topmost panel would.
            if (stack.members.some((member) => member.z > surface.z)) return null;
            return (
              <OverlayStack
                key={`stack-${stack.parentId}`}
                sessionId={sessionId}
                title={surfaceMap?.get(stack.parentId)?.title ?? surface.title}
                members={stack.members}
                front={stack.front}
                anchor={stack.anchor}
                onPicked={giveKeysBack}
                scale={scaleOf(stack.front)}
              />
            );
          })}
          {/* A leaving copy never takes focus or keys. */}
          {leaving.map((surface) => single({ ...surface, focused: false, capturing: false }, true))}
        </div>
      </div>
      {keyBarFor ? (
        <div className="pointer-events-auto absolute inset-x-0 bottom-0 flex justify-center" style={{ padding: SCREEN_PAD }}>
          <SurfaceKeyBar sessionId={sessionId} surfaceId={keyBarFor} className={cn(OVERLAY_SURFACE, 'max-w-full p-1')} />
        </div>
      ) : null}
    </div>
  );
};
