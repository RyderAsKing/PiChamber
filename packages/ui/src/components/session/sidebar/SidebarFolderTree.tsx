import React from 'react';
import { DndContext } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Icon } from '@/components/icon/Icon';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ProjectIcon } from '@/components/ui/ProjectIcon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { updateDesktopSettings } from '@/lib/persistence';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { formatSessionCount } from '@/lib/sessionRetention';
import { sessionEvents } from '@/lib/sessionEvents';
import { cn, formatPathForDisplay } from '@/lib/utils';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useSessionDisplayStore } from '@/stores/useSessionDisplayStore';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { useFolderSorting } from './hooks/useFolderSorting';
import { formatSessionsNeedingInputLabel, hasPendingInput } from './sessionAttention';
import { ListMotionContext } from './listMotionContext';
import { SessionRow } from './SessionRow';
import { SessionRowVariantContext, treeRowGapClassName } from './sessionRowVariant';
import type { SessionShelves } from './sessionShelves';
import { SessionShelfRowContext } from './sessionShelfRowContext';
import { useSidebar } from './sidebarContext';
import { SessionCards, SidebarListLayout } from './SidebarListLayout';
import { DisclosureChevron, SidebarSectionHeading, SidebarSessionLikeButton } from './sidebarRowChrome';
import {
  clearMountedCollapsedFolders,
  COLLAPSED_FOLDERS_STORAGE_KEY,
  readStoredSet,
  setMountedCollapsedFolders,
  writeStored,
} from './sidebarStorage';
import { HOME_PROJECT_ID, type ProjectSection, type SessionListItem, type SessionNode } from './types';
import { sidebarRowIconClassName, sidebarRowLabelClassName } from './utils';

const SAVE_DELAY_MS = 700;

let saveTimer: ReturnType<typeof setTimeout> | undefined;
/** Which folders are closed is kept on this device and, once it settles, with the folders on the server. */
const saveCollapsed = (collapsed: ReadonlySet<string>) => {
  writeStored(COLLAPSED_FOLDERS_STORAGE_KEY, [...collapsed]);
  clearTimeout(saveTimer);
  const runtimeKey = getRuntimeKey();
  saveTimer = setTimeout(() => {
    // After a switch of server the folders are another server's, or not known yet.
    if (getRuntimeKey() !== runtimeKey) return;
    const projects = useProjectsStore.getState().projects.map((project) => ({ ...project, sidebarCollapsed: collapsed.has(project.id) }));
    void updateDesktopSettings({ projects }).catch(() => {});
  }, SAVE_DELAY_MS);
};

/** The closed folders. Turning to another folder opens it. */
const useCollapsedFolders = () => {
  const [collapsed, setCollapsed] = React.useState(() => readStoredSet(COLLAPSED_FOLDERS_STORAGE_KEY));
  const tokenRef = React.useRef<symbol | null>(null);
  if (tokenRef.current === null) tokenRef.current = Symbol('sidebar-folder-tree');
  React.useEffect(() => {
    const token = tokenRef.current!;
    setMountedCollapsedFolders(token, collapsed);
    return () => clearMountedCollapsedFolders(token);
  }, [collapsed]);
  const toggle = React.useCallback((id: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      saveCollapsed(next);
      return next;
    });
  }, []);
  const activeId = useProjectsStore((state) => state.activeProjectId);
  const previousActiveRef = React.useRef(activeId);
  React.useEffect(() => {
    const previous = previousActiveRef.current;
    previousActiveRef.current = activeId;
    if (previous && activeId && previous !== activeId && collapsed.has(activeId)) toggle(activeId);
  }, [activeId, collapsed, toggle]);
  return { collapsed, toggle };
};

/** What the sessions of a closed folder are up to; one waiting for the user comes first. */
const ClosedFolderMark: React.FC<{ sessions: readonly SessionNode[] }> = ({ sessions }) => {
  // Negative while any session works, otherwise how many wait for input.
  const state = usePiSessionSnapshot(({ catalog }) => {
    const records = sessions.map((node) => catalog.byId.get(node.session.id));
    const waiting = records.filter((record) => hasPendingInput(record?.pendingInput)).length;
    return waiting || (records.some((record) => record?.lifecycle === 'busy' || record?.lifecycle === 'retry') ? -1 : 0);
  }, undefined, 'catalog');
  if (state === 0) return null;
  const label = state > 0 ? formatSessionsNeedingInputLabel(state) : 'Session active';
  return (
    <span className="ml-1 inline-flex shrink-0 items-center" aria-label={label} title={label}>
      {state > 0
        ? <span className="size-1.5 shrink-0 rounded-full bg-status-warning" />
        : <WorkingMark size="sm" className="shrink-0 text-primary" />}
    </span>
  );
};

const actionClassName =
  'inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-[opacity,background-color,color] hover:bg-interactive-active hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50';
const actionHiddenClassName =
  'opacity-0 pointer-events-none group-hover/project:opacity-100 group-hover/project:pointer-events-auto group-focus-within/project:opacity-100 group-focus-within/project:pointer-events-auto';

interface FolderProps {
  section: ProjectSection;
  collapsed: boolean;
  sortable: boolean;
  onToggle: (id: string) => void;
  onEdit: (id: string) => void;
}

const Folder: React.FC<FolderProps> = ({ section: { project, sessions }, collapsed, sortable, onToggle, onEdit }) => {
  const { alwaysShowActions, newSession } = useSidebar();
  const move = React.useContext(ListMotionContext);
  const isHome = project.id === HOME_PROJECT_ID;
  const homeDirectory = useDirectoryStore((state) => state.homeDirectory);
  const stickyHeaders = useSessionDisplayStore((state) => state.stickyZoneHeaders);
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: project.id, disabled: !sortable });
  const [menuOpen, setMenuOpen] = React.useState(false);
  const pressOpensMenuRef = React.useRef(false);

  const isEmpty = sessions.length === 0;
  // A closed folder is only its header, so it has nothing to stick over; leaving
  // it out keeps the scroller from tracking a sticky box per folder.
  const isSticky = stickyHeaders && !collapsed && !isHome;
  const startSession = () => {
    if (!isHome) useProjectsStore.getState().setActiveProjectIdOnly(project.id);
    newSession({ selectedProjectId: project.id, ...(isHome ? {} : { directoryOverride: project.normalizedPath }) });
  };
  const menuItems = (Item: typeof ContextMenuItem | typeof DropdownMenuItem) => (
    <>
      <Item onClick={startSession}><Icon name="add" className="mr-1.5 size-4" />New session</Item>
      <Item onClick={() => onEdit(project.id)}><Icon name="pencil-ai" className="mr-1.5 size-4" />Edit folder</Item>
      <Item onClick={() => useProjectsStore.getState().removeProject(project.id)} className="text-destructive focus:text-destructive">
        <Icon name="close" className="mr-1.5 size-4" />Close folder
      </Item>
    </>
  );

  const header = (
    <div
      data-sidebar-tree-row=""
      className="relative flex items-center gap-1 rounded-xl px-3 py-1.5 transition-colors hover:bg-interactive-hover"
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-expanded={!collapsed}
            style={{ touchAction: 'manipulation' }}
            {...listeners}
            onMouseDown={(event) => {
              listeners?.onMouseDown?.(event);
              pressOpensMenuRef.current = event.button === 2 || (event.button === 0 && event.ctrlKey);
            }}
            onClick={(event) => {
              // Dropping the focus lets the hover actions hide when the pointer leaves.
              event.currentTarget.blur();
              // A keyboard press has no click count, and no mouse press before it to reset the ref.
              if (!pressOpensMenuRef.current || event.detail === 0) move(() => onToggle(project.id));
            }}
            className={cn(
              treeRowGapClassName,
              'flex min-w-0 flex-1 items-center rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
              !isHome && 'cursor-grab active:cursor-grabbing',
            )}
          >
            {isHome
              ? <Icon name="folder" className={cn(sidebarRowIconClassName, 'text-subtle-foreground')} />
              : <ProjectIcon directory={project.normalizedPath} label={project.label} className={sidebarRowIconClassName} />}
            <span className={cn(sidebarRowLabelClassName, 'font-medium text-foreground')}>{project.label}</span>
            {collapsed && sessions.length > 0 ? (
              <span className="shrink-0 typography-micro text-subtle-foreground tabular-nums" aria-label={formatSessionCount(sessions.length)}>
                {sessions.length}
              </span>
            ) : null}
            {collapsed ? <ClosedFolderMark sessions={sessions} /> : null}
            {/* The left padding keeps the label clear of the hover actions. */}
            <span
              className={cn(
                'ml-auto inline-flex shrink-0 items-center pl-2 text-muted-foreground transition-[padding]',
                isEmpty && 'invisible',
                !alwaysShowActions && 'group-hover/project:pl-14 group-focus-within/project:pl-14',
              )}
            >
              <DisclosureChevron open={!collapsed} />
            </span>
          </button>
        </TooltipTrigger>
        {/* On touch a long press opens the menu, and the path would cover it. */}
        {alwaysShowActions || isHome ? null : (
          <TooltipContent side="right" sideOffset={8}>{formatPathForDisplay(project.normalizedPath, homeDirectory)}</TooltipContent>
        )}
      </Tooltip>

      {/* Touch has no hover, so there a long press opens the same menu. */}
      {alwaysShowActions ? null : (
        <div className={cn('absolute top-1/2 z-10 flex -translate-y-1/2 items-center gap-0.5', isEmpty ? 'right-2' : 'right-7')}>
          <Tooltip>
            <TooltipTrigger asChild>
              <button type="button" onClick={startSession} className={cn(actionClassName, actionHiddenClassName)} aria-label="New session">
                <Icon name="add" className="size-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={4}>New session</TooltipContent>
          </Tooltip>
          {isHome ? null : (
            <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className={cn(actionClassName, menuOpen ? 'bg-interactive-active text-foreground' : actionHiddenClassName)}
                  aria-label="Folder menu"
                >
                  <Icon name="more-fill" className="size-4" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[180px]">{menuItems(DropdownMenuItem)}</DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div ref={setNodeRef} style={{ transform: CSS.Translate.toString(transform), transition }} className={cn('relative', isDragging && 'opacity-60')}>
      <ContextMenu disabled={isHome || isDragging}>
        <ContextMenuTrigger
          render={(
            <div
              data-motion-key={`folder:${project.id}`}
              className={cn(
                'group/project select-none text-left',
                // The ::before covers the scroller's top padding above a stuck header.
                isSticky && 'oc-sidebar-sticky-header sticky top-0 z-20 bg-sidebar before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-2 before:bg-sidebar',
              )}
            />
          )}
        >
          {header}
          {isSticky ? (
            <span
              aria-hidden
              className="oc-sidebar-sticky-header-fade pointer-events-none absolute inset-x-0 top-full h-4 bg-gradient-to-b from-sidebar to-transparent"
            />
          ) : null}
        </ContextMenuTrigger>
        <ContextMenuContent className="min-w-[180px]">{menuItems(ContextMenuItem)}</ContextMenuContent>
      </ContextMenu>

      {collapsed ? null : (
        <div className="pb-1 pt-0.5">
          {sessions.map((node) => <SessionRow key={node.session.id} node={node} project={project} />)}
        </div>
      )}
    </div>
  );
};

/** The By folder view: Pinned, every folder with its sessions, then Snoozed and Archived. */
export const SidebarFolderTree: React.FC<{
  sections: readonly ProjectSection[];
  shelves: SessionShelves;
  archived: readonly SessionListItem[];
  onEditFolder: (id: string) => void;
}> = ({ sections, shelves, archived, onEditFolder }) => {
  // A search lists every match in its folder; its rows still read their shelf for their menus.
  const searching = useSidebar().query !== '';
  const { collapsed, toggle } = useCollapsedFolders();
  const sorting = useFolderSorting();

  const isShelved = (node: SessionNode) => ['pinned', 'snoozed'].includes(shelves.sectionById.get(node.session.id) ?? '');
  const listed = searching ? sections : sections.map((section) => (
    section.sessions.some(isShelved) ? { ...section, sessions: section.sessions.filter((node) => !isShelved(node)) } : section
  ));
  const folders = listed.filter((section) => section.project.id !== HOME_PROJECT_ID);
  const home = listed.find((section) => section.project.id === HOME_PROJECT_ID);
  const sortable = folders.length > 1 && !searching;
  const folder = (section: ProjectSection) => (
    <Folder
      key={section.project.id}
      section={section}
      collapsed={!searching && collapsed.has(section.project.id)}
      sortable={sortable && section !== home}
      onToggle={toggle}
      onEdit={onEditFolder}
    />
  );

  return (
    <SessionShelfRowContext.Provider value={shelves}>
      <SidebarListLayout snoozed={searching ? undefined : shelves.snoozed} archived={searching ? undefined : archived}>
        <div className="flex flex-col gap-1">
          {!searching && shelves.pinned.length > 0 ? (
            <section aria-label="Pinned" data-session-shelf="pinned">
              <SidebarSectionHeading label="Pinned" first />
              <SessionCards items={shelves.pinned} />
            </section>
          ) : null}
          <SessionRowVariantContext.Provider value="tree">
            <DndContext {...sorting}>
              <SortableContext items={folders.map((section) => section.project.id)} strategy={verticalListSortingStrategy}>
                {folders.map(folder)}
              </SortableContext>
            </DndContext>
            {home ? folder(home) : null}
            <SidebarSessionLikeButton icon="add" onClick={() => sessionEvents.requestDirectoryDialog()}>Add folder</SidebarSessionLikeButton>
          </SessionRowVariantContext.Provider>
        </div>
      </SidebarListLayout>
    </SessionShelfRowContext.Provider>
  );
};
