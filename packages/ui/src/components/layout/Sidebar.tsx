import React from 'react';
import { cn } from '@/lib/utils';
import { useNarrowWindow } from '@/lib/device';
import { ErrorBoundary } from '../ui/ErrorBoundary';
import { useUIStore } from '@/stores/useUIStore';
import { ResizeHandle } from './ResizeHandle';
import { usePanelSlide } from './usePanelSlide';

const MIN_WIDTH = 280;
const MAX_WIDTH = 500;

const clampWidth = (width: number) => Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width));

/**
 * The sessions sidebar: slides in and out, and resizes from its right edge.
 * In a narrow window it lies over the chat, which would not fit beside it.
 */
export const Sidebar: React.FC<{ isOpen: boolean; onClose: () => void; children: React.ReactNode }> = ({ isOpen, onClose, children }) => {
  const sidebarWidth = useUIStore((state) => state.sidebarWidth);
  const setSidebarWidth = useUIStore((state) => state.setSidebarWidth);
  const slide = usePanelSlide(isOpen);
  const narrow = useNarrowWindow();
  const sidebarRef = React.useRef<HTMLElement | null>(null);
  const [isResizing, setIsResizing] = React.useState(false);

  const openWidth = clampWidth(sidebarWidth || MIN_WIDTH);
  const widthStyle = (width: number) => {
    const value = narrow ? `min(${width}px, 85vw)` : `${width}px`;
    return { width: value, minWidth: value, maxWidth: value };
  };
  const drawWidth = (width: number) => {
    const sidebar = sidebarRef.current;
    if (!sidebar) return;
    Object.assign(sidebar.style, widthStyle(width));
    sidebar.style.setProperty('--oc-left-sidebar-width', `${width}px`);
  };

  return (
    <>
      {narrow && isOpen ? <button type="button" aria-label="Close sidebar" className="absolute inset-0 z-40 bg-black/25" onClick={onClose} /> : null}
      <aside
        ref={sidebarRef}
        className={cn('flex h-full overflow-hidden bg-sidebar motion-reduce:transition-none', narrow ? 'absolute left-0 top-0 z-50' : 'relative')}
        style={{
          ...widthStyle(slide.layoutVisible ? openWidth : 0),
          ['--oc-left-sidebar-width' as string]: `${openWidth}px`,
          overflowX: 'clip',
          transform: isResizing || slide.slidIn ? 'translateX(0)' : 'translateX(-100%)',
          transition: isResizing ? 'none' : slide.transition,
        }}
        aria-hidden={!isOpen || !slide.layoutVisible}
      >
        {isOpen && (
          <>
            <div
              className="pointer-events-none absolute inset-0 z-30 shadow-[inset_-2px_0_10px_-2px_rgb(0_0_0_/_0.06)]"
              aria-hidden="true"
            />
            {narrow ? null : (
              <ResizeHandle
                edge="right"
                label="Resize left panel"
                width={openWidth}
                clamp={clampWidth}
                onDrag={drawWidth}
                onActive={setIsResizing}
                onEnd={setSidebarWidth}
              />
            )}
          </>
        )}
        <div
          className={cn('relative z-10 flex h-full max-w-full shrink-0 flex-col', (isResizing || !isOpen) && 'pointer-events-none', !isOpen && 'select-none')}
          style={{ width: narrow ? '100%' : 'var(--oc-left-sidebar-width)', overflowX: 'hidden' }}
        >
          <div className="min-h-0 flex-1 overflow-y-auto">
            <ErrorBoundary>{children}</ErrorBoundary>
          </div>
        </div>
      </aside>
    </>
  );
};
