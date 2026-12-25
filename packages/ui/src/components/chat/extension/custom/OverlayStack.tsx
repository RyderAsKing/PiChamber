import * as React from 'react';

import { Button } from '@/components/ui/button';
import type { PiExtensionSurfaceState } from '@/lib/pi/reducers/customSurfaceReducers';
import { cn } from '@/lib/utils';
import { SCREEN_CLASS, useExtensionPaletteStyle } from './extensionPalette';
import { OVERLAY_SURFACE, layoutOf, panelLabel, placementStyle, type StackAnchor } from './overlayStacks';
import { TerminalLines } from './TerminalLines';
import { LINE_HEIGHT, MONO } from './surfaceDom';
import { focusSurface } from './surfaceTransport';

/** Px each card behind the front one shows above it. */
const STACK_PEEK = 8;
/** Cards drawn behind the front one; more panels only add tabs. */
const STACK_DEPTH = 2;
/**
 * Pi's overlay box: exactly width x height cells, on a raised surface of
 * PiChamber's own. In a terminal an overlay is just cells over the screen;
 * here a component that draws no border of its own (many do) would read as
 * loose text over the chat, so every overlay gets the same edge, just
 * outside its cells.
 */
export const OverlayBox: React.FC<{ sessionId: string; surface: PiExtensionSurfaceState; scale: number }> = ({ sessionId, surface, scale }) => {
  const layout = layoutOf(surface);
  const paletteStyle = useExtensionPaletteStyle();
  // Frames redraw this up to 30 times a second; keep the style object stable.
  const style = React.useMemo(
    () => (scale !== 1 ? { ...paletteStyle, zoom: scale } : paletteStyle),
    [paletteStyle, scale],
  );
  return (
    <div
      className={cn(OVERLAY_SURFACE, 'max-w-full p-1', paletteStyle && SCREEN_CLASS)}
      style={style}
    >
      <div
        className="relative overflow-hidden"
        style={{ width: `${layout.width}ch`, maxWidth: '100%', height: layout.height * LINE_HEIGHT }}
      >
        <TerminalLines sessionId={sessionId} surface={surface} scale={scale} />
      </div>
    </div>
  );
};

/**
 * Panels one command opened, as tabs over a stack of cards. The stack stays
 * where it first appeared (`anchor`), so neither picking a tab nor closing
 * a panel moves it; the front card is the focused panel (or the one Pi
 * would draw on top) at its own size, and cards behind show only their
 * edge. A tab focuses its panel, as `handle.focus()` would, and keys keep
 * going where they went. Once one panel is left it keeps the spot, without
 * tabs.
 */
export const OverlayStack: React.FC<{
  sessionId: string;
  title: string;
  members: PiExtensionSurfaceState[];
  front: PiExtensionSurfaceState;
  anchor: StackAnchor;
  onPicked: () => void;
  scale: number;
}> = ({ sessionId, title, members, front, anchor, onPicked, scale }) => {
  const layout = { ...layoutOf(front), ...anchor };
  const tabbed = members.length > 1;
  const behind = Math.min(STACK_DEPTH, members.length - 1);
  // Cards behind wear the same screen as the front one.
  const paletteStyle = useExtensionPaletteStyle();
  const tabsBelow = layout.row < 3;
  return (
    <div role="group" aria-label={`${title} panels`} className={cn('absolute isolate pointer-events-auto', MONO)} style={placementStyle(layout)}>
      {tabbed ? (
        <div
          role="tablist"
          aria-label={`${title} panels`}
          data-extension-tabs
          onKeyDown={(event) => {
            const current = members.findIndex((member) => member.surfaceId === front.surfaceId);
            const next = event.key === 'ArrowRight' ? (current + 1) % members.length
              : event.key === 'ArrowLeft' ? (current - 1 + members.length) % members.length
                : event.key === 'Home' ? 0
                  : event.key === 'End' ? members.length - 1
                    : null;
            if (next === null) return;
            event.preventDefault();
            event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
            if (next !== current) void focusSurface(sessionId, members[next]!.surfaceId);
          }}
          className="absolute left-0 flex max-w-[calc(100vw-2rem)] items-center gap-1 overflow-x-auto rounded-md bg-card p-0.5 font-sans"
          style={tabsBelow ? { top: 'calc(100% + 4px)' } : { bottom: `calc(100% + ${behind * STACK_PEEK + 4}px)` }}
        >
          {members.map((member, index) => {
            const selected = member.surfaceId === front.surfaceId;
            return (
              <Button
                key={member.surfaceId}
                type="button"
                variant="chip"
                size="xs"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                className={cn('shrink-0', selected && 'bg-interactive-selection text-interactive-selection-foreground')}
                // Keep key focus on the overlay that owns the keyboard.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  onPicked();
                  if (!selected || !member.focused) void focusSurface(sessionId, member.surfaceId);
                }}
              >
                {panelLabel(member, index)}
              </Button>
            );
          })}
        </div>
      ) : null}
      {Array.from({ length: behind }, (_, index) => {
        const depth = index + 1;
        return (
          <div
            key={depth}
            aria-hidden
            className={cn('absolute inset-0', OVERLAY_SURFACE, paletteStyle && SCREEN_CLASS)}
            style={{
              ...paletteStyle,
              zIndex: -depth,
              transform: `translateY(-${depth * STACK_PEEK}px) scale(${1 - depth * 0.04})`,
              transformOrigin: 'top center',
            }}
          />
        );
      })}
      <div
        key={front.surfaceId}
        role={tabbed ? 'tabpanel' : 'dialog'}
        aria-label={`Extension: ${title}, ${panelLabel(front, members.indexOf(front))}`}
        className="pi-surface-pop"
      >
        <OverlayBox sessionId={sessionId} surface={front} scale={scale} />
      </div>
    </div>
  );
};
