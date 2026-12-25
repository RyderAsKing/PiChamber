import React from 'react';

import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import { cn } from '@/lib/utils';
import { tabletPanelStyles, type createTabletPanel } from './panelSurface';
import type { useSidePanelWidth } from './useSidePanelWidth';

/** A full-height panel beside the chat on a tablet, with an edge to drag for its width. */
export const TabletSidePanel: React.FC<{
  surface: ReturnType<typeof createTabletPanel>;
  size: ReturnType<typeof useSidePanelWidth>;
  open: boolean;
  resizeLabel: string;
  className: string;
  children: React.ReactNode;
}> = ({ surface, size, open, resizeLabel, className, children }) => {
  const isLeft = surface.side === 'left';
  return (
    <aside
      ref={surface.shell}
      className={cn('relative flex h-full shrink-0 flex-col overflow-clip border-border/70 pt-[var(--oc-safe-area-top,0px)]',
        open && (isLeft ? 'border-r' : 'border-l'),
        className,
      )}
      style={{
        width: open ? 'var(--oc-side-panel-width)' : 0,
        ['--oc-side-panel-width' as string]: `${size.width}px`,
      }}
      inert={!open}
      data-page-scroll-lock="true"
    >
      <div
        ref={surface.content}
        className={cn(
          'flex h-full min-h-0 w-[var(--oc-side-panel-width)] shrink-0 flex-col overflow-x-hidden bg-inherit',
          // Towards the chat, so a panel dragged open from no width at all shows over it.
          isLeft ? 'self-start' : 'self-end',
          size.isResizing && 'pointer-events-none',
        )}
        style={tabletPanelStyles(surface.side, open)}
      >
        <ErrorBoundary>{children}</ErrorBoundary>
      </div>
      {open ? (
        <div
          // After the content and at z-50: panes bring their own z-50 overlays (the file editor, for one).
          className={cn('absolute inset-y-0 z-50 w-6 cursor-col-resize touch-none', isLeft ? 'right-0' : 'left-0')}
          role="separator"
          aria-orientation="vertical"
          aria-label={resizeLabel}
          {...size.handleProps}
        >
          <div
            className={cn(
              'absolute inset-y-0 w-[3px] transition-colors',
              isLeft ? 'right-0' : 'left-0',
              size.isResizing && 'bg-[var(--interactive-border)]',
            )}
          />
        </div>
      ) : null}
    </aside>
  );
};
