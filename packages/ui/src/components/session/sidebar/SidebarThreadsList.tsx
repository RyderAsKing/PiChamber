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
import { useSessionUIStore } from '@/sync/session-ui-store';
import { updateSessionShelf } from './hooks/useSessionShelves';
import { SessionRow } from './SessionRow';
import type { SessionShelves } from './sessionShelves';
import { SessionShelfRowContext } from './sessionShelfRowContext';
import { useSidebar } from './sidebarContext';
import { SidebarSectionHeading, SidebarSessionLikeButton } from './sidebarRowChrome';
import { readStoredSet, writeStored } from './sidebarStorage';
import type { SessionListItem } from './types';

const EXPANDED_SHELVES_KEY = 'oc.sidebar.shelves.expanded';
// Archived can hold hundreds of sessions, so it opens on a short page.
const ARCHIVED_FIRST_PAGE = 10;
const ARCHIVED_PAGE = 20;

export const SessionCards: React.FC<{ items: readonly SessionListItem[]; showFolder?: boolean }> = ({ items, showFolder = true }) => (
  items.map(({ node, project }) => <SessionRow key={node.session.id} node={node} project={project} showFolder={showFolder} />)
);

/** A section at the bottom of a list that starts folded; which ones are open is kept per device. */
const Shelf: React.FC<{ id: string; label: string; items: readonly SessionListItem[]; paged?: boolean; showFolder?: boolean }> = ({
  id, label, items, paged = false, showFolder,
}) => {
  const searching = useSidebar().query !== '';
  const currentId = useSessionUIStore((state) => state.currentSessionId);
  const [opened, setOpened] = React.useState(() => readStoredSet(EXPANDED_SHELVES_KEY).has(id));
  const [limit, setLimit] = React.useState(ARCHIVED_FIRST_PAGE);
  if (items.length === 0) return null;

  const expanded = searching || opened;
  const toggle = () => {
    const shelves = readStoredSet(EXPANDED_SHELVES_KEY);
    if (opened) shelves.delete(id);
    else shelves.add(id);
    writeStored(EXPANDED_SHELVES_KEY, [...shelves]);
    setOpened(!opened);
    setLimit(ARCHIVED_FIRST_PAGE);
  };
  const remaining = paged && !searching ? Math.max(0, items.length - limit) : 0;
  // The open session stays listed even past the page.
  const visible = remaining > 0 ? items.filter((item, index) => index < limit || item.node.session.id === currentId) : items;
  return (
    <section aria-label={label} data-session-shelf={id}>
      <SidebarSectionHeading label={label} count={items.length} expanded={expanded} onToggle={toggle} />
      {expanded ? <SessionCards items={visible} showFolder={showFolder} /> : null}
      {expanded && remaining > 0 ? (
        <SidebarSessionLikeButton icon="arrow-down-s" onClick={() => setLimit(limit + ARCHIVED_PAGE)}>
          {`Show ${Math.min(ARCHIVED_PAGE, remaining)} more`}
        </SidebarSessionLikeButton>
      ) : null}
    </section>
  );
};

const NO_ITEMS: readonly SessionListItem[] = [];

/** Snoozed and Archived, at the bottom of the sidebar. */
export const BottomShelves: React.FC<{
  snoozed?: readonly SessionListItem[];
  archived: readonly SessionListItem[];
  showFolder?: boolean;
}> = ({ snoozed = NO_ITEMS, archived, showFolder }) => (
  <div className="mt-auto pt-1">
    <Shelf id="snoozed" label="Snoozed" items={snoozed} showFolder={showFolder} />
    <Shelf id="archived" label="Archived" items={archived} showFolder={showFolder} paged />
  </div>
);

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
  // "Recent" only needs a name beside another section.
  const showRecentHeading = showPinned || showWorking || snoozed.length > 0 || archived.length > 0;
  const nothingRecent = snoozed.length > 0
    ? 'Nothing recent. Snoozed sessions are below.'
    : archived.length > 0 ? 'Nothing recent. Archived sessions are below.' : 'Nothing recent.';

  const list = (
    <div className="flex min-h-full flex-1 flex-col" data-sidebar-threads="">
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
        {showRecentHeading ? <SidebarSectionHeading label="Recent" first={!showPinned && !showWorking} /> : null}
        <SessionCards items={active} />
        {active.length === 0 && !query ? (
          <div className="px-3 py-1.5 typography-micro text-subtle-foreground">
            {dragged ? 'Drop here to keep it in the list' : nothingRecent}
          </div>
        ) : null}
      </DropZone>
      <BottomShelves snoozed={snoozed} archived={archived} />
    </div>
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
