import React from 'react';
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { cn } from '@/lib/utils';
import { isSessionPinned, useSessionPinnedStore } from '@/stores/useSessionPinnedStore';
import { updateSessionShelf } from './hooks/useSessionShelves';
import type { SessionShelves } from './sessionShelves';
import { SessionShelfRowContext } from './sessionShelfRowContext';
import { useSidebar } from './sidebarContext';
import { SidebarEmptyState } from './SidebarEmptyState';
import { SessionCards, SidebarListLayout } from './SidebarListLayout';
import { SidebarSectionHeading } from './sidebarRowChrome';
import type { SessionListItem } from './types';

type DropTarget = 'pinned' | 'active';

const DropZone: React.FC<{ target: DropTarget; dragging: boolean; children: React.ReactNode }> = ({ target, dragging, children }) => {
  const { setNodeRef, isOver } = useDroppable({ id: target });
  return (
    <div
      ref={setNodeRef}
      className={cn(
        'rounded-xl transition-colors',
        dragging && 'outline outline-1 -outline-offset-1 outline-transparent',
        dragging && isOver && 'bg-interactive-hover outline-[var(--interactive-border)]',
      )}
    >
      {children}
    </div>
  );
};

interface DraggedSession {
  sessionId: string;
  sessionDirectory: string | null;
  sessionTitle: string;
}

/** Dropping a session pins or unpins it, and wakes a snoozed one. */
const dropSession = ({ sessionId, sessionDirectory: directory }: DraggedSession, wasSnoozed: boolean, target: DropTarget) => {
  if (wasSnoozed) updateSessionShelf(sessionId, { snoozedUntil: null }, directory, 'Could not wake the session');
  const pins = useSessionPinnedStore.getState();
  if (directory && isSessionPinned(pins.ids, directory, sessionId) !== (target === 'pinned')) pins.toggle({ directory, sessionId });
};

/**
 * The Threads view: Pinned, then sessions running now, then every other by
 * when it was last active, with Snoozed and Archived at the bottom. With a
 * pointer a session can be dragged to Pinned or back to the list.
 */
export const SidebarThreadsList: React.FC<{
  shelves: SessionShelves;
  archived: readonly SessionListItem[];
}> = ({ shelves, archived }) => {
  const { mobileVariant, query } = useSidebar();
  const [dragged, setDragged] = React.useState<(DraggedSession & { width?: number }) | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));
  const { pinned, working, active, snoozed } = shelves;

  const showPinned = pinned.length > 0 || dragged !== null;
  const showWorking = working.length > 0;
  // First in the list, "Recent" would only repeat the toolbar's "Sessions" above it.
  const showRecentHeading = showPinned || showWorking;
  const putAway = [snoozed.length > 0 && 'Snoozed', archived.length > 0 && 'Archived'].filter(Boolean).join(' and ');

  const list = (
    <SidebarListLayout snoozed={snoozed} archived={archived}>
      {showPinned ? (
        <DropZone target="pinned" dragging={dragged !== null}>
          <SidebarSectionHeading label="Pinned" first />
          <SessionCards items={pinned} />
          {pinned.length === 0 ? <div className="px-3 py-2 typography-micro text-subtle-foreground">Drop here to pin</div> : null}
        </DropZone>
      ) : null}
      {showWorking ? (
        <section aria-label="Working" data-session-shelf="working">
          <SidebarSectionHeading label="Working" first={!showPinned} />
          <SessionCards items={working} />
        </section>
      ) : null}
      <DropZone target="active" dragging={dragged !== null}>
        {showRecentHeading ? <SidebarSectionHeading label="Recent" /> : null}
        <SessionCards items={active} />
        {active.length > 0 || query ? null : dragged || showRecentHeading ? (
          <div className="px-3 py-1.5 typography-micro text-subtle-foreground">
            {dragged ? 'Drop here to keep it in the list' : 'Nothing recent'}
          </div>
        ) : (
          <SidebarEmptyState title="No recent sessions" text={`Your earlier ones are in ${putAway}, below.`} />
        )}
      </DropZone>
    </SidebarListLayout>
  );
  const onDragEnd = ({ active: row, over }: DragEndEvent) => {
    setDragged(null);
    const session = row.data.current as DraggedSession;
    const from = shelves.sectionById.get(session.sessionId);
    if (over && from) dropSession(session, from === 'snoozed', over.id as DropTarget);
  };

  return (
    <SessionShelfRowContext.Provider value={shelves}>
      {mobileVariant ? list : (
        <DndContext
          sensors={sensors}
          collisionDetection={pointerWithin}
          onDragStart={({ active: row }) => setDragged({ ...(row.data.current as DraggedSession), width: row.rect.current.initial?.width })}
          onDragCancel={() => setDragged(null)}
          onDragEnd={onDragEnd}
        >
          {list}
          <DragOverlay>
            {dragged ? (
              <div
                style={{ width: dragged.width }}
                className="pointer-events-none flex items-center rounded-xl border border-[var(--interactive-border)] bg-[var(--surface-elevated)] px-3 py-2"
              >
                <div className="min-w-0 flex-1 truncate typography-ui-label text-foreground">{dragged.sessionTitle}</div>
              </div>
            ) : null}
          </DragOverlay>
        </DndContext>
      )}
    </SessionShelfRowContext.Provider>
  );
};
