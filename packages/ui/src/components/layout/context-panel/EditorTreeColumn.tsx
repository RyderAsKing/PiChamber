import React from 'react';
import { useUIStore } from '@/stores/useUIStore';
import { cn } from '@/lib/utils';
import { ResizeHandle } from '../ResizeHandle';
import { SidebarFilesTree } from '../SidebarFilesTree';
import type { EditorTree } from './useEditorTree';

const MIN_WIDTH = 200;
const MAX_WIDTH = 480;
/** The editor keeps at least this much of the panel; the tree gives way first. */
const EDITOR_MIN_WIDTH = 280;
/** How narrow the tree may get while giving way to the editor. */
const FIT_MIN_WIDTH = 160;

/**
 * The Files panel's tree: on the right, resized from its left edge. In a
 * panel too narrow to share with an open file it lies over the whole editor,
 * so the file keeps its full width and no unreadable strip of it shows.
 */
export const EditorTreeColumn: React.FC<{ tree: EditorTree }> = ({ tree: { shown, overlay, dismiss } }) => {
  const savedWidth = useUIStore((state) => state.contextEditorTreeWidth);
  const setWidth = useUIStore((state) => state.setContextEditorTreeWidth);
  const [isResizing, setIsResizing] = React.useState(false);
  const columnRef = React.useRef<HTMLDivElement | null>(null);

  // The width the tree shares with the editor; null until measured or while hidden.
  const [rowWidth, setRowWidth] = React.useState<number | null>(null);
  React.useLayoutEffect(() => {
    const row = columnRef.current?.parentElement;
    if (!row) return;
    const observer = new ResizeObserver(([entry]) => {
      const next = entry?.contentRect.width ?? 0;
      setRowWidth(next > 0 ? Math.round(next) : null);
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, []);

  // The saved width is a preference: in a narrow panel the tree shrinks so the
  // file stays readable, and grows back when the panel widens.
  const fit = (width: number) => {
    if (rowWidth === null) return width;
    return overlay ? rowWidth : Math.max(FIT_MIN_WIDTH, Math.min(width, rowWidth - EDITOR_MIN_WIDTH));
  };
  const width = fit(savedWidth);
  const drawWidth = (next: number) => {
    columnRef.current?.style.setProperty('width', `${next}px`);
    columnRef.current?.style.setProperty('--oc-editor-tree-width', `${next}px`);
  };

  return (
    <div
      ref={columnRef}
      className={cn(
        'h-full flex-shrink-0 overflow-hidden bg-background motion-reduce:transition-none',
        overlay ? 'absolute inset-y-0 right-0 z-20' : 'relative border-l border-border',
        !shown && 'border-l-0',
        !isResizing && 'transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]',
      )}
      style={{ width: shown ? `${width}px` : 0, ['--oc-editor-tree-width' as string]: `${width}px`, overflowX: 'clip' }}
      aria-hidden={!shown}
    >
      {/* Over the whole editor it has no width to choose. */}
      {shown && !overlay ? (
        <ResizeHandle
          edge="left"
          label="Resize file tree"
          width={width}
          clamp={(next) => fit(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(next))))}
          onDrag={drawWidth}
          onActive={setIsResizing}
          onEnd={setWidth}
        />
      ) : null}
      <div
        className={cn(
          'relative z-10 h-full shrink-0 transition-opacity duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
          (isResizing || !shown) && 'pointer-events-none',
          !shown && 'select-none opacity-0',
        )}
        style={{ width: 'var(--oc-editor-tree-width)' }}
        // Escape leaves a tree over the file, unless the search used it to clear itself.
        // A folded tree can still have the focus: its Escape is the panel's.
        onKeyDown={shown && dismiss ? (event) => {
          if (event.key !== 'Escape' || event.defaultPrevented) return;
          event.preventDefault();
          dismiss();
        } : undefined}
      >
        <SidebarFilesTree onBackToFile={dismiss} />
      </div>
    </div>
  );
};
