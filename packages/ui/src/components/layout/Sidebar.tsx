import React from 'react';
import { cn } from '@/lib/utils';
import { ErrorBoundary } from '../ui/ErrorBoundary';
import { useUIStore } from '@/stores/useUIStore';
import { usePanelSlide } from './usePanelSlide';

const MIN_WIDTH = 280;
const MAX_WIDTH = 500;

const clampWidth = (width: number) => Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width));

/** The sessions sidebar: slides in and out, and resizes from its right edge. */
export const Sidebar: React.FC<{ isOpen: boolean; children: React.ReactNode }> = ({ isOpen, children }) => {
    const sidebarWidth = useUIStore((state) => state.sidebarWidth);
    const setSidebarWidth = useUIStore((state) => state.setSidebarWidth);
    const slide = usePanelSlide(isOpen);
    const sidebarRef = React.useRef<HTMLElement | null>(null);
    // While dragging, the width is written straight to the element: rendering
    // the session list for every pointer move would not keep up.
    const dragRef = React.useRef<{ pointerId: number; startX: number; startWidth: number; width: number } | null>(null);
    const [isResizing, setIsResizing] = React.useState(false);

    const openWidth = clampWidth(sidebarWidth || MIN_WIDTH);
    const layoutWidth = isResizing && dragRef.current ? dragRef.current.width : slide.layoutVisible ? openWidth : 0;

    const handlePointerDown = (event: React.PointerEvent) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: openWidth, width: openWidth };
        setIsResizing(true);
        event.preventDefault();
    };

    const handlePointerMove = (event: React.PointerEvent) => {
        const drag = dragRef.current;
        const sidebar = sidebarRef.current;
        if (!sidebar || drag?.pointerId !== event.pointerId) return;
        drag.width = clampWidth(drag.startWidth + event.clientX - drag.startX);
        const width = `${drag.width}px`;
        Object.assign(sidebar.style, { width, minWidth: width, maxWidth: width });
        sidebar.style.setProperty('--oc-left-sidebar-width', width);
    };

    const handlePointerEnd = (event: React.PointerEvent) => {
        const drag = dragRef.current;
        if (drag?.pointerId !== event.pointerId) return;
        dragRef.current = null;
        setIsResizing(false);
        setSidebarWidth(drag.width);
    };

    return (
        <aside
            ref={sidebarRef}
            className="relative flex h-full overflow-hidden bg-sidebar motion-reduce:transition-none"
            style={{
                width: `${layoutWidth}px`,
                minWidth: `${layoutWidth}px`,
                maxWidth: `${layoutWidth}px`,
                ['--oc-left-sidebar-width' as string]: `${isResizing ? layoutWidth : openWidth}px`,
                overflowX: 'clip',
                transform: isResizing || slide.slidIn ? 'translateX(0)' : 'translateX(-100%)',
                transition: isResizing ? 'none' : slide.transition,
            }}
            aria-hidden={!isOpen || layoutWidth === 0}
        >
            {isOpen && (
                <>
                    <div
                        className="pointer-events-none absolute inset-0 z-30 shadow-[inset_-2px_0_10px_-2px_rgb(0_0_0_/_0.06)]"
                        aria-hidden="true"
                    />
                    <div
                        className={cn(
                            'absolute right-0 top-0 z-20 h-full w-[3px] cursor-col-resize transition-colors hover:bg-[var(--interactive-border)]/80',
                            isResizing && 'bg-[var(--interactive-border)]',
                        )}
                        onPointerDown={handlePointerDown}
                        onPointerMove={handlePointerMove}
                        onPointerUp={handlePointerEnd}
                        onPointerCancel={handlePointerEnd}
                        role="separator"
                        aria-orientation="vertical"
                        aria-label="Resize left panel"
                    />
                </>
            )}
            <div
                className={cn(
                    'relative z-10 flex h-full shrink-0 flex-col',
                    isResizing && 'pointer-events-none',
                    !isOpen && 'pointer-events-none select-none',
                )}
                style={{ width: 'var(--oc-left-sidebar-width)', overflowX: 'hidden' }}
            >
                <div className="min-h-0 flex-1 overflow-y-auto">
                    <ErrorBoundary>{children}</ErrorBoundary>
                </div>
            </div>
        </aside>
    );
};
