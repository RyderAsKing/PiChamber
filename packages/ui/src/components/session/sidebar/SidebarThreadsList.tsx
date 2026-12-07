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
  type DragStartEvent,
} from '@dnd-kit/core';

import type { SessionShelfSection } from '@/lib/sessionShelf';
import { cn } from '@/lib/utils';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/icon/Icon';
import { isSessionPinned, useSessionPinnedStore } from '@/stores/useSessionPinnedStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { updateSessionShelf } from './hooks/useSessionShelves';
import type { SessionShelves, ShelfListItem } from './sessionShelves';
import { SessionShelfRowContext, type SessionShelfRowState } from './sessionShelfRowContext';
import {
  ARCHIVED_FOLDER_FILTER_ALL,
  archivedFolderFilterLabel,
  buildArchivedFolderFilterOptions,
  filterArchivedRows,
  readArchivedFolderFilter,
  resolveArchivedFolderFilter,
  writeArchivedFolderFilter,
  type ArchivedFolderFilterRow,
} from './archivedFolderFilter';
import { SidebarSectionHeading, SidebarSessionLikeButton } from './sidebarRowChrome';
import type { ProjectSection, SessionNode } from './types';

export interface ThreadsListItem {
  node: SessionNode;
  project: ProjectSection['project'];
  projectLabel: string;
  isPinned: boolean;
  timestamp: number;
  globalSession: boolean;
}

export type ShelfId = 'snoozed' | 'archived';
type DropTarget = 'pinned' | 'active';

const SHELF_LABELS: Record<ShelfId, string> = {
  snoozed: 'Snoozed',
  archived: 'Archived',
};

const isShelfId = (id: unknown): id is ShelfId => id === 'snoozed' || id === 'archived';

// Archived can hold hundreds of sessions, so it opens on a short page.
const ARCHIVED_FIRST_PAGE = 10;
const ARCHIVED_PAGE = 20;

const EXPANDED_SHELVES_STORAGE_KEY = 'oc.sidebar.shelves.expanded';

const readExpandedShelves = (): Set<ShelfId> => {
  try {
    const raw = getDeferredSafeStorage().getItem(EXPANDED_SHELVES_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    if (!Array.isArray(parsed)) return new Set();
    // Values from retired shelves (`settled`) are ignored.
    return new Set(parsed.filter(isShelfId));
  } catch {
    return new Set();
  }
};

/** Shelves start collapsed; which ones are open is remembered per device. */
const useExpandedShelves = () => {
  const [expanded, setExpanded] = React.useState<Set<ShelfId>>(readExpandedShelves);
  const toggle = React.useCallback((id: ShelfId) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      try {
        getDeferredSafeStorage().setItem(EXPANDED_SHELVES_STORAGE_KEY, JSON.stringify([...next]));
      } catch { /* ignored */ }
      return next;
    });
  }, []);
  return { expanded, toggle };
};

type RenderSessionNode = (
  node: SessionNode,
  depth?: number,
  groupDirectory?: string | null,
  projectId?: string | null,
  archivedBucket?: boolean,
  secondaryMeta?: { projectLabel?: string | null; branchLabel?: string | null; showFolderLabel?: boolean; globalSession?: boolean } | null,
  renderContext?: 'project' | 'recent',
) => React.ReactNode;

const DropZone: React.FC<{
  target: DropTarget;
  dragging: boolean;
  className?: string;
  children: React.ReactNode;
}> = ({ target, dragging, className, children }) => {
  const { setNodeRef, isOver } = useDroppable({ id: `shelf-drop:${target}`, data: { type: 'shelf', target } });
  return (
    <div
      ref={setNodeRef}
      data-shelf-drop={target}
      className={cn(
        'rounded-xl transition-colors',
        dragging && 'outline outline-1 -outline-offset-1 outline-transparent',
        dragging && isOver && 'bg-interactive-hover outline-[var(--interactive-border)]',
        className,
      )}
    >
      {children}
    </div>
  );
};

const THREADS_SHELVES: readonly ShelfId[] = ['snoozed', 'archived'];

/**
 * The collapsible Snoozed and Archived sections at the bottom of the Threads
 * list, the By folder tree, and Workspace. A collapsed section shows only its
 * heading, even when it holds the open session; Archived pages its rows. With
 * `archivedFolderFilter`, the Archived heading also filters by folder: a
 * filter menu on hover (always shown on touch) while the shelf is open, and a
 * removable pill naming the folder while a filter is active. The selection is
 * remembered per device.
 */
export const SessionShelfStack = <T extends ShelfListItem & ArchivedFolderFilterRow>({
  shelfIds,
  shelves,
  renderItem,
  hasSessionSearchQuery,
  mobileVariant = false,
  archivedFolderFilter = false,
  className,
}: {
  shelfIds: readonly ShelfId[];
  shelves: Partial<Record<ShelfId, readonly T[]>>;
  renderItem: (item: T) => React.ReactNode;
  hasSessionSearchQuery: boolean;
  mobileVariant?: boolean;
  /** Offer the Archived folder filter. Off where the shelf already lists one folder. */
  archivedFolderFilter?: boolean;
  className?: string;
}): React.ReactNode => {
  const { expanded, toggle } = useExpandedShelves();
  const currentSessionId = useSessionUIStore((state) => state.currentSessionId);
  const [archivedLimit, setArchivedLimit] = React.useState(ARCHIVED_FIRST_PAGE);

  // The Archived shelf lists one folder's rows at a time. The selection is a
  // per-device preference; a stored selection whose option disappeared falls
  // back to All, and the heading stays while any archived session exists, so
  // the filter can always be switched back.
  const projects = useProjectsStore((state) => state.projects);
  const projectOrder = React.useMemo(() => projects.map((project) => project.id), [projects]);
  const archivedRowsAll = React.useMemo(() => shelves.archived ?? [], [shelves.archived]);
  const archivedOptions = React.useMemo(
    () => buildArchivedFolderFilterOptions(archivedRowsAll, projectOrder),
    [archivedRowsAll, projectOrder],
  );
  const [storedArchivedFilter, setStoredArchivedFilter] = React.useState(readArchivedFolderFilter);
  const [archivedFilterMenuOpen, setArchivedFilterMenuOpen] = React.useState(false);
  const archivedFilter = archivedFolderFilter
    ? resolveArchivedFolderFilter(storedArchivedFilter, archivedOptions)
    : ARCHIVED_FOLDER_FILTER_ALL;
  // All plus a single folder would offer the same rows twice.
  const canFilterArchived = archivedFolderFilter && archivedOptions.length > 2;
  const archivedRows = React.useMemo(
    () => filterArchivedRows(archivedRowsAll, archivedFilter),
    [archivedRowsAll, archivedFilter],
  );
  const selectArchivedFilter = (id: string) => {
    setStoredArchivedFilter(id);
    writeArchivedFolderFilter(id);
  };

  // While searching, every match shows; shelves open so results are not hidden.
  const isExpanded = (id: ShelfId) => hasSessionSearchQuery || expanded.has(id);
  const shelfPresence = (id: ShelfId) => (
    id === 'archived' ? archivedRowsAll.length : (shelves[id]?.length ?? 0)
  );
  const visibleIds = shelfIds.filter((id) => shelfPresence(id) > 0);
  if (visibleIds.length === 0) return null;

  const pagedRows = (id: ShelfId, rows: readonly T[]): readonly T[] => {
    if (id !== 'archived' || hasSessionSearchQuery || rows.length <= archivedLimit) return rows;
    const visible = rows.slice(0, archivedLimit);
    // The open session stays visible even past the page.
    const current = rows.find((item) => item.node.session.id === currentSessionId);
    return current && !visible.includes(current) ? [...visible, current] : visible;
  };

  return (
    <div className={className}>
      {visibleIds.map((id) => {
        const rows = id === 'archived' ? archivedRows : shelves[id] ?? [];
        const shelfExpanded = isExpanded(id);
        const visibleRows = shelfExpanded ? pagedRows(id, rows) : [];
        const remaining = id === 'archived' && shelfExpanded && !hasSessionSearchQuery
          ? rows.length - Math.min(archivedLimit, rows.length)
          : 0;
        return (
          <section key={id} aria-label={SHELF_LABELS[id]} data-session-shelf={id}>
            <SidebarSectionHeading
              label={SHELF_LABELS[id]}
              count={rows.length}
              expanded={shelfExpanded}
              onToggle={() => {
                if (id === 'archived') setArchivedLimit(ARCHIVED_FIRST_PAGE);
                toggle(id);
              }}
              inline={id === 'archived' && archivedFilter !== ARCHIVED_FOLDER_FILTER_ALL ? (
                <button
                  type="button"
                  aria-label={`Clear folder filter: ${archivedFolderFilterLabel(archivedFilter, archivedOptions)}`}
                  onClick={() => selectArchivedFilter(ARCHIVED_FOLDER_FILTER_ALL)}
                  className="group/pill flex h-5 min-w-0 items-center gap-0.5 rounded-md bg-interactive-selection pl-1.5 pr-0.5 typography-micro font-normal text-interactive-selection-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                >
                  <span className="truncate">{archivedFolderFilterLabel(archivedFilter, archivedOptions)}</span>
                  <Icon name="close" className="size-3 shrink-0 opacity-70 group-hover/pill:opacity-100" />
                </button>
              ) : null}
              actions={id === 'archived' && canFilterArchived && shelfExpanded ? (
                <DropdownMenu open={archivedFilterMenuOpen} onOpenChange={setArchivedFilterMenuOpen}>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label="Filter by folder"
                      className={cn(
                        'inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-[opacity,background-color,color] hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
                        archivedFilterMenuOpen
                          ? 'bg-interactive-active text-foreground'
                          : !mobileVariant && 'opacity-0 pointer-events-none group-hover/heading:opacity-100 group-hover/heading:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto',
                      )}
                    >
                      <Icon name="filter-3" className="size-4" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-[160px]">
                    {archivedOptions.map((option) => (
                      <DropdownMenuItem key={option.id} onSelect={() => selectArchivedFilter(option.id)}>
                        <span className="truncate">{option.label}</span>
                        {option.id === archivedFilter ? (
                          <Icon name="check" className="ml-auto size-3.5 shrink-0" />
                        ) : null}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            />
            {visibleRows.map(renderItem)}
            {remaining > 0 ? (
              <SidebarSessionLikeButton
                icon="arrow-down-s"
                mobileVariant={mobileVariant}
                onClick={() => setArchivedLimit((limit) => limit + ARCHIVED_PAGE)}
              >
                {`Show ${Math.min(ARCHIVED_PAGE, remaining)} more`}
              </SidebarSessionLikeButton>
            ) : null}
          </section>
        );
      })}
    </div>
  );
};

interface SidebarThreadsListProps {
  items: readonly ThreadsListItem[];
  shelves: SessionShelves<ThreadsListItem>;
  /** Archived sessions, newest first; empty while searching, when they show in place. */
  archived: readonly ThreadsListItem[];
  renderSessionNode: RenderSessionNode;
  hasSessionSearchQuery: boolean;
  mobileVariant: boolean;
  emptyState: React.ReactNode;
  searchEmptyState: React.ReactNode;
}

/**
 * The Threads view: Pinned, then sessions running now, then every other
 * session by when it was last active, with the collapsible Snoozed and
 * Archived sections anchored at the bottom of the sidebar. On desktop a
 * session can be dragged to Pinned or back to the list.
 */
const SidebarThreadsListComponent: React.FC<SidebarThreadsListProps> = ({
  items,
  shelves,
  archived,
  renderSessionNode,
  hasSessionSearchQuery,
  mobileVariant,
  emptyState,
  searchEmptyState,
}) => {
  const [dragging, setDragging] = React.useState<{ sessionId: string; title: string; width: number | null } | null>(null);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));

  const rowState = React.useMemo<SessionShelfRowState>(
    () => ({ sectionById: shelves.sectionById, wokeIds: shelves.wokeIds }),
    [shelves.sectionById, shelves.wokeIds],
  );

  const renderItem = (item: ThreadsListItem) => (
    <React.Fragment key={item.node.session.id}>
      {renderSessionNode(
        item.node,
        0,
        item.node.session.directory ?? item.project.normalizedPath,
        item.project.id,
        false,
        { projectLabel: item.projectLabel, showFolderLabel: true, globalSession: item.globalSession },
        'project',
      )}
    </React.Fragment>
  );

  const handleDragStart = (event: DragStartEvent) => {
    const data = event.active.data.current as { type?: string; sessionId?: string; sessionTitle?: string } | undefined;
    if (data?.type !== 'session' || !data.sessionId) return;
    const width = event.active.rect.current.initial?.width;
    setDragging({ sessionId: data.sessionId, title: data.sessionTitle ?? 'Session', width: typeof width === 'number' ? width : null });
  };

  const handleDragEnd = (event: DragEndEvent) => {
    setDragging(null);
    const active = event.active.data.current as { type?: string; sessionId?: string; sessionDirectory?: string | null } | undefined;
    const over = event.over?.data.current as { type?: string; target?: DropTarget } | undefined;
    if (active?.type !== 'session' || !active.sessionId || over?.type !== 'shelf' || !over.target) return;
    const sessionId = active.sessionId;
    const directory = active.sessionDirectory ?? null;
    const from = shelves.sectionById.get(sessionId);
    if (!from) return;
    moveSession(sessionId, directory, from, over.target);
  };

  if (items.length === 0 && archived.length === 0) {
    return <>{hasSessionSearchQuery ? searchEmptyState : emptyState}</>;
  }

  const isDragging = Boolean(dragging);
  const showPinned = shelves.pinned.length > 0 || isDragging;
  const showWorking = shelves.working.length > 0;
  // "Recent" only needs a name when another section sits beside it.
  const showRecentHeading = showPinned || showWorking
    || shelves.snoozed.length > 0 || archived.length > 0;

  const list = (
    <div className="flex min-h-full flex-1 flex-col" data-sidebar-threads="">
      {showPinned ? (
        <DropZone target="pinned" dragging={isDragging}>
          <SidebarSectionHeading label={'Pinned'} first />
          {shelves.pinned.map(renderItem)}
          {isDragging && shelves.pinned.length === 0 ? (
            <div className="px-3 py-2 typography-micro text-subtle-foreground">{'Drop here to pin'}</div>
          ) : null}
        </DropZone>
      ) : null}

      {showWorking ? (
        <section aria-label={'Working'} data-session-shelf="working">
          <SidebarSectionHeading label={'Working'} first={!showPinned} />
          {shelves.working.map(renderItem)}
        </section>
      ) : null}

      <DropZone target="active" dragging={isDragging}>
        {showRecentHeading ? <SidebarSectionHeading label={'Recent'} first={!showPinned && !showWorking} /> : null}
        {shelves.active.map(renderItem)}
        {shelves.active.length === 0 && !hasSessionSearchQuery ? (
          <div className="px-3 py-1.5 typography-micro text-subtle-foreground">
            {isDragging
              ? 'Drop here to keep it in the list'
              : shelves.snoozed.length > 0
                ? 'Nothing recent. Snoozed sessions are below.'
                : archived.length > 0 ? 'Nothing recent. Archived sessions are below.' : 'Nothing recent.'}
          </div>
        ) : null}
      </DropZone>

      <SessionShelfStack
        shelfIds={THREADS_SHELVES}
        shelves={{ snoozed: shelves.snoozed, archived }}
        renderItem={renderItem}
        hasSessionSearchQuery={hasSessionSearchQuery}
        mobileVariant={mobileVariant}
        archivedFolderFilter
        className="mt-auto pt-1"
      />
    </div>
  );

  return (
    <SessionShelfRowContext.Provider value={rowState}>
      {mobileVariant ? list : (
        <DndContext
          sensors={sensors}
          collisionDetection={pointerWithin}
          onDragStart={handleDragStart}
          onDragCancel={() => setDragging(null)}
          onDragEnd={handleDragEnd}
        >
          {list}
          <DragOverlay>
            {dragging ? (
              <div
                style={{ width: dragging.width ? `${dragging.width}px` : 'auto' }}
                className="pointer-events-none flex items-center rounded-xl border border-[var(--interactive-border)] bg-[var(--surface-elevated)] px-3 py-2"
              >
                <div className="min-w-0 flex-1 truncate typography-ui-label text-foreground">{dragging.title}</div>
              </div>
            ) : null}
          </DragOverlay>
        </DndContext>
      )}
    </SessionShelfRowContext.Provider>
  );
};

/**
 * What a drop means. Pinning and un-pinning use the pin store; waking a
 * snoozed session uses the shelf store.
 */
const moveSession = (
  sessionId: string,
  directory: string | null,
  from: SessionShelfSection,
  to: DropTarget,
) => {
  const pins = useSessionPinnedStore.getState();
  const isPinned = isSessionPinned(pins.ids, directory, sessionId);
  const setPinned = (pinned: boolean) => {
    if (!directory || isPinned === pinned) return;
    pins.toggle({ directory, sessionId });
  };
  if (from === 'snoozed') {
    updateSessionShelf(sessionId, { snoozedUntil: null }, directory, 'Could not wake the session');
  }
  setPinned(to === 'pinned');
};

export const SidebarThreadsList = React.memo(SidebarThreadsListComponent);
