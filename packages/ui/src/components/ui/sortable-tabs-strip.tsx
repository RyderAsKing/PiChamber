import React from 'react';
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type Modifier,
} from '@dnd-kit/core';
import {
  SortableContext,
  horizontalListSortingStrategy,
  useSortable,
} from '@dnd-kit/sortable';
import { CSS as DndCSS } from '@dnd-kit/utilities';

import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';
import { useDeviceInfo } from '@/lib/device';
import { Icon } from "@/components/icon/Icon";

export type SortableTabsStripItem = {
  id: string;
  label: string;
  icon?: React.ReactNode;
  title?: string;
  closable?: boolean;
  closeLabel?: string;
};

type SortableTabsStripProps = {
  items: SortableTabsStripItem[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onClose?: (id: string) => void;
  onReorder?: (activeId: string, overId: string) => void;
};

// Keep in sync with `.underline-tabs__indicator--is-animated` in index.css.
const SWITCH_ANIMATION_MS = 280;
const NUDGE_PX = 4;

const restrictToXAxis: Modifier = ({ transform }) => ({ ...transform, y: 0 });

const SortableTab: React.FC<{ id: string; children: React.ReactNode }> = ({ id, children }) => {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  return (
    <div
      ref={setNodeRef}
      data-sortable-tab-id={id}
      style={{ transform: DndCSS.Transform.toString(transform), transition }}
      className={cn('h-full rounded-md', isDragging && 'opacity-50')}
      {...attributes}
      {...listeners}
    >
      {children}
    </div>
  );
};

const StaticTab: React.FC<{ id: string; children: React.ReactNode }> = ({ id, children }) => (
  <div className="h-full" data-sortable-tab-id={id}>{children}</div>
);

/** A mouse wheel only scrolls vertically, so it scrolls overflowing tabs sideways. Sideways swipes pass through. */
const scrollSideways = (event: WheelEvent) => {
  const element = event.currentTarget as HTMLElement;
  const furthest = element.scrollWidth - element.clientWidth;
  if (event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX) || furthest <= 0) return;
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
    : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? element.clientWidth : 1;
  event.preventDefault();
  element.scrollLeft = Math.min(furthest, Math.max(0, element.scrollLeft + event.deltaY * unit));
};

/** A row of underlined tabs that scrolls sideways when it overflows; drag to reorder when `onReorder` is given. */
export const SortableTabsStrip: React.FC<SortableTabsStripProps> = ({ items, activeId, onSelect, onClose, onReorder }) => {
  const isMobile = useUIStore((state) => state.isMobile);
  const { isTablet } = useDeviceInfo();
  const alwaysShowClose = isMobile || isTablet;
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const tabRefs = React.useRef(new Map<string, HTMLElement>());
  const [overflow, setOverflow] = React.useState({ left: false, right: false });
  const [line, setLine] = React.useState<{ left: number; width: number } | null>(null);
  // Off until the user switches tabs, so the first measurement and any resize
  // move the line instantly.
  const [glide, setGlide] = React.useState(false);
  const [pressedId, setPressedId] = React.useState<string | null>(null);
  const lastSwitchAt = React.useRef(0);
  const itemIds = React.useMemo(() => items.map((item) => item.id), [items]);
  const orderKey = itemIds.join('\x00');
  const shown = React.useRef<{ activeId: string | null; orderKey: string } | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));

  // Pressing a neighbouring tab leans the line toward it before the selection
  // commits, which makes the control feel physical.
  const pressedIndex = pressedId === null ? -1 : itemIds.indexOf(pressedId);
  const activeIndex = activeId === null ? -1 : itemIds.indexOf(activeId);
  const nudge = pressedIndex < 0 || activeIndex < 0 ? 0 : Math.sign(pressedIndex - activeIndex) * NUDGE_PX;

  const measureLine = React.useCallback(() => {
    const container = scrollRef.current;
    const tab = activeId ? tabRefs.current.get(activeId) : undefined;
    // Offsets, unlike getBoundingClientRect, ignore the transform of an
    // ancestor that is still animating in.
    let left = 0;
    for (let element = tab; element && element !== container; element = element.offsetParent as HTMLElement | undefined) {
      left += element.offsetLeft;
    }
    const next = container && tab ? { left, width: tab.offsetWidth } : null;
    setLine((current) => (current && next && Math.abs(current.left - next.left) < 0.5 && Math.abs(current.width - next.width) < 0.5
      ? current
      : next));
  }, [activeId]);

  const measureOverflow = React.useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const left = element.scrollLeft > 2;
    const right = element.scrollLeft + element.clientWidth < element.scrollWidth - 2;
    setOverflow((current) => (current.left === left && current.right === right ? current : { left, right }));
  }, []);

  React.useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    measureOverflow();
    const observer = new ResizeObserver(() => {
      measureOverflow();
      // A resize snaps the line, except while a switch still animates, when
      // the active tab may legitimately change size.
      if (performance.now() - lastSwitchAt.current > SWITCH_ANIMATION_MS) setGlide(false);
      measureLine();
    });
    observer.observe(element);
    const tab = activeId ? tabRefs.current.get(activeId) : undefined;
    if (tab) observer.observe(tab);
    element.addEventListener('scroll', measureOverflow, { passive: true });
    element.addEventListener('wheel', scrollSideways, { passive: false });
    return () => {
      observer.disconnect();
      element.removeEventListener('scroll', measureOverflow);
      element.removeEventListener('wheel', scrollSideways);
    };
  }, [activeId, items.length, measureLine, measureOverflow]);

  React.useLayoutEffect(() => measureLine());

  React.useLayoutEffect(() => {
    const before = shown.current;
    shown.current = { activeId, orderKey };
    if (!before) return;
    // Opening, closing or reordering tabs moves the line without a switch: that snaps.
    const switched = before.activeId !== activeId && before.orderKey === orderKey;
    if (switched) lastSwitchAt.current = performance.now();
    setGlide(switched);
  }, [activeId, orderKey]);

  React.useEffect(() => {
    if (!activeId) return;
    const frame = window.requestAnimationFrame(() => {
      tabRefs.current.get(activeId)?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      measureOverflow();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeId, items.length, measureOverflow]);

  const Tab = onReorder ? SortableTab : StaticTab;
  const release = () => setPressedId(null);

  const list = (
    <div className="relative flex h-full min-w-0 flex-1">
      {overflow.left ? <div className="pointer-events-none absolute inset-y-0 left-0 z-20 w-6 bg-gradient-to-r from-background to-transparent" /> : null}
      {overflow.right ? <div className="pointer-events-none absolute inset-y-0 right-0 z-20 w-6 bg-gradient-to-l from-background to-transparent" /> : null}
      <div
        ref={scrollRef}
        className="relative flex h-full min-w-0 flex-1 items-center overflow-x-auto overflow-y-hidden scrollbar-none"
        role="tablist"
        aria-label="Tabs"
      >
        {line ? (
          <div
            className={cn(
              'pointer-events-none absolute left-0 -bottom-px z-10 h-[3px] rounded-t-[2px] bg-[var(--primary-base)]',
              glide && 'underline-tabs__indicator--is-animated',
            )}
            style={{ transform: `translate3d(${line.left + nudge}px, 0, 0)`, width: `${line.width}px` }}
            aria-hidden
          />
        ) : null}
        {items.map((item) => {
          const isActive = item.id === activeId;
          const closable = item.closable !== false && Boolean(onClose);
          const closeLabel = item.closeLabel ?? `Close ${item.label} tab`;
          const close = (event: React.MouseEvent) => {
            event.preventDefault();
            event.stopPropagation();
            onClose?.(item.id);
          };
          return (
            <Tab key={item.id} id={item.id}>
              <div
                ref={(element) => {
                  if (element) tabRefs.current.set(item.id, element);
                  else tabRefs.current.delete(item.id);
                }}
                // A middle click closes the tab, as in a browser, and must not start autoscroll.
                onAuxClick={closable ? (event) => { if (event.button === 1) close(event); } : undefined}
                onMouseDown={closable ? (event) => { if (event.button === 1) event.preventDefault(); } : undefined}
                className={cn(
                  'group relative z-10 flex h-full min-w-0 shrink-0 flex-nowrap items-center bg-transparent',
                  isActive ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => onSelect(item.id)}
                  onPointerDown={() => {
                    setGlide(true);
                    setPressedId(item.id);
                  }}
                  onPointerUp={release}
                  onPointerLeave={release}
                  onPointerCancel={release}
                  className="flex h-full min-w-0 max-w-56 flex-nowrap items-center justify-start gap-1.5 truncate px-3 text-left typography-micro"
                  title={item.title ?? item.label}
                >
                  {item.icon ? (
                    <span
                      className={cn(
                        'relative flex h-4 w-4 shrink-0 items-center justify-center transition-colors duration-200 ease-out',
                        isActive ? 'text-[var(--primary-base)]' : 'text-muted-foreground',
                      )}
                    >
                      <span className={cn('flex items-center justify-center transition-opacity', closable && (alwaysShowClose ? 'opacity-0' : 'group-hover:opacity-0'))}>
                        {item.icon}
                      </span>
                      {closable ? (
                        <span
                          role="button"
                          tabIndex={-1}
                          className={cn(
                            'absolute inset-0 z-20 flex !min-h-0 !min-w-0 items-center justify-center rounded-sm text-muted-foreground transition-opacity hover:text-foreground',
                            alwaysShowClose ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
                          )}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={close}
                          aria-label={closeLabel}
                          title={closeLabel}
                        >
                          <Icon name="close" className="h-3.5 w-3.5" />
                        </span>
                      ) : null}
                    </span>
                  ) : null}
                  <span className="truncate leading-[1.2]">{item.label}</span>
                </button>
                {closable && !item.icon ? (
                  <button
                    type="button"
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={close}
                    className={cn(
                      'relative z-20 mr-1 inline-flex aspect-square h-[65%] min-h-4 !min-w-0 max-h-5 items-center justify-center rounded-sm text-muted-foreground transition-opacity hover:text-foreground',
                      isActive ? 'hover:bg-interactive-hover/60' : 'opacity-0 hover:bg-interactive-hover/80 group-hover:opacity-100',
                    )}
                    aria-label={closeLabel}
                    title={closeLabel}
                  >
                    <Icon name="close" className="h-3 w-3" />
                  </button>
                ) : null}
              </div>
            </Tab>
          );
        })}
      </div>
    </div>
  );

  if (!onReorder) return list;

  const reorder = ({ active, over }: DragEndEvent) => {
    if (over && active.id !== over.id) onReorder(String(active.id), String(over.id));
  };
  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={reorder} modifiers={[restrictToXAxis]}>
      <SortableContext items={itemIds} strategy={horizontalListSortingStrategy}>
        {list}
      </SortableContext>
      <DragOverlay dropAnimation={null} />
    </DndContext>
  );
};
