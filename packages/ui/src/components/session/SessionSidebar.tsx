import React from 'react';
import { useMobileAppActions } from '@/apps/mobileAppContext';
import { Icon } from '@/components/icon/Icon';
import { ProjectEditDialog } from '@/components/layout/ProjectEditDialog';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { TooltipProvider } from '@/components/ui/tooltip';
import { BackgroundTasksMenu } from '@/components/worktree/BackgroundTasksMenu';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { useDeviceInfo } from '@/lib/device';
import { normalizePath } from '@/lib/pathNormalization';
import { setActiveSidebarSearchQuery } from '@/lib/sessionCycle';
import { DEFAULT_SIDEBAR_VIEW_MODE, isSidebarViewMode, oneFolderViewMode } from '@/lib/sidebarViewMode';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useSessionMultiSelectStore } from '@/stores/useSessionMultiSelectStore';
import { useSidebarSpaceStore } from '@/stores/useSidebarSpaceStore';
import { useUIStore } from '@/stores/useUIStore';
import { streamPerfCount, streamPerfMark } from '@/stores/utils/streamDebug';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { BulkActionBar } from './sidebar/BulkActionBar';
import { FolderSession } from './sidebar/FolderSession';
import { useSidebarSessions } from './sidebar/hooks/useSidebarSessions';
import { archiveSessionWithUndo } from './sidebar/sessionArchive';
import { sessionDeleteRequest } from './sidebar/sessionDelete';
import { SessionDeleteDialog } from './sidebar/SessionDeleteDialog';
import { SidebarContext, type DeleteRequest, type Sidebar } from './sidebar/sidebarContext';
import { SidebarConnectionBanner } from './sidebar/SidebarConnectionBanner';
import { FOLDER_FILTER_ALL, folderFilterOptions, readFolderFilter, resolveFolderFilter, writeFolderFilter } from './sidebar/sidebarFolderFilter';
import { SidebarFooter } from './sidebar/SidebarFooter';
import { SidebarHeader } from './sidebar/SidebarHeader';
import { SidebarNav } from './sidebar/SidebarNav';
import { countSessions, firstOpenSession, scopeDirectories, scopeSections, searchSections } from './sidebar/sidebarSections';
import { SidebarSessionList } from './sidebar/SidebarSessionList';
import { SidebarSpacesBar } from './sidebar/SidebarSpacesBar';
import { clearMountedFolderFilter, setMountedFolderFilter } from './sidebar/sidebarStorage';
import { HOME_PROJECT_ID, type SidebarProject } from './sidebar/types';
import { WorktreeCloseDialog, type WorktreeCloseRequest } from './sidebar/WorktreeCloseDialog';

interface SessionSidebarProps {
  isVisible?: boolean;
  mobileVariant?: boolean;
  /** Lists this folder alone, and leaves out what is about several. */
  projectId?: string;
  onSessionSelected?: (sessionId: string) => void;
  onNavigateAway?: () => void;
  allowReselect?: boolean;
}

const SessionSidebarComponent: React.FC<SessionSidebarProps> = ({
  isVisible = true,
  mobileVariant = false,
  projectId,
  onSessionSelected,
  onNavigateAway,
  allowReselect = false,
}) => {
  streamPerfMark('react.session_sidebar_render');
  streamPerfCount('ui.session_sidebar.render');
  const [searchText, setSearchText] = React.useState<string | null>(null);
  const [deleteRequest, setDeleteRequest] = React.useState<DeleteRequest | null>(null);
  const [closeRequest, setCloseRequest] = React.useState<WorktreeCloseRequest | null>(null);
  const [editingFolderId, setEditingFolderId] = React.useState<string | null>(null);
  const [folderFilter, setFolderFilter] = React.useState(readFolderFilter);
  const folderFilterTokenRef = React.useRef<symbol | null>(null);
  if (folderFilterTokenRef.current === null) folderFilterTokenRef.current = Symbol('sidebar-folder-filter');
  React.useEffect(() => {
    const token = folderFilterTokenRef.current!;
    setMountedFolderFilter(token, folderFilter);
    return () => clearMountedFolderFilter(token);
  }, [folderFilter]);

  const { isTablet } = useDeviceInfo();
  const mobileAppActions = useMobileAppActions();
  const storedViewMode = useUIStore((state) => state.sidebarViewMode);
  const chosenViewMode = isSidebarViewMode(storedViewMode) ? storedViewMode : DEFAULT_SIDEBAR_VIEW_MODE;
  const isOneFolder = projectId !== undefined;
  const viewMode = isOneFolder ? oneFolderViewMode(chosenViewMode) : chosenViewMode;
  const isWorkspace = viewMode === 'workspace';
  const debouncedText = useDebouncedValue(searchText, 120);
  // Opening a session or closing the field ends the search at once.
  const query = searchText === null ? '' : (debouncedText ?? '').trim().toLowerCase();
  React.useEffect(() => {
    setActiveSidebarSearchQuery(query);
    return () => setActiveSidebarSearchQuery('');
  }, [query]);

  const { worktreesByProject, sections, archivedSections, openSessions } = useSidebarSessions(isVisible, query !== '' || viewMode === 'timeline');
  const editingFolder = useProjectsStore((state) => state.projects.find((project) => project.id === editingFolderId) ?? null);
  const selecting = useSessionMultiSelectStore((state) => state.enabled);
  const hasSelection = useSessionMultiSelectStore((state) => state.selectedIds.size > 0);
  const connection = usePiSessionSnapshot((state) => state.connection, undefined, 'chrome');
  const daemonStarting = usePiSessionSnapshot((state) => state.error?.code === 'DAEMON_STARTING', undefined, 'chrome');

  const latest = { openSessions, onSessionSelected, onNavigateAway, allowReselect, mobileVariant };
  const latestRef = React.useRef(latest);
  latestRef.current = latest;
  const actions = React.useMemo<Pick<Sidebar, 'select' | 'archive' | 'remove' | 'confirmDelete' | 'newSession'>>(() => {
    const confirmDelete: Sidebar['confirmDelete'] = (request) => {
      if (useUIStore.getState().showDeletionDialog) setDeleteRequest(request);
      else request.run();
    };
    return {
      confirmDelete,
      select: (sessionId, directory, { keepPanelOpen = false } = {}) => {
        streamPerfMark('navigation.session_select');
        const { allowReselect, onSessionSelected } = latestRef.current;
        const ui = useSessionUIStore.getState();
        const isNew = ui.currentSessionId !== sessionId;
        useUIStore.getState().closeMainSurfaces();
        setSearchText(null);
        if (isNew) {
          streamPerfMark('navigation.session_state_set');
          ui.setCurrentSession(sessionId, directory);
        }
        if (!keepPanelOpen && (isNew || allowReselect)) onSessionSelected?.(sessionId);
      },
      archive: (session) => {
        void archiveSessionWithUndo(session, latestRef.current.openSessions);
      },
      remove: (session, { skipConfirm = false } = {}) => {
        const request = sessionDeleteRequest(session, latestRef.current.openSessions);
        if (skipConfirm) request.run();
        else confirmDelete(request);
      },
      newSession: (options) => {
        useUIStore.getState().closeMainSurfaces();
        useSessionUIStore.getState().openNewSessionDraft(options);
        latestRef.current.onNavigateAway?.();
      },
    };
  }, []);
  const sidebar = React.useMemo<Sidebar>(() => ({
    ...actions,
    query,
    mobileVariant,
    isOneFolder,
    alwaysShowActions: mobileVariant || isTablet,
    allowQuickArchive: !mobileVariant && !isTablet,
  }), [actions, isOneFolder, isTablet, mobileVariant, query]);

  // Workspace shows the folder picked in its bar; the other views filter by folder.
  const spaceId = useSidebarSpaceStore((state) => state.selectedSpaceId);
  const worktreePath = useSidebarSpaceStore((state) => state.selectedWorktreePath);
  const filterOptions = React.useMemo(() => folderFilterOptions(sections, archivedSections), [archivedSections, sections]);
  const selectedFilter = React.useMemo(
    () => resolveFolderFilter(folderFilter, filterOptions),
    [filterOptions, folderFilter],
  );
  const shownFolderIds = React.useMemo(
    () => projectId ?? (isWorkspace
      ? spaceId
      : selectedFilter.length === 0 ? null : selectedFilter.map((option) => option.id)),
    [isWorkspace, projectId, selectedFilter, spaceId],
  );
  const shownWorktree = isWorkspace ? worktreePath : undefined;
  const shown = React.useMemo(
    () => scopeSections(query ? searchSections(sections, query) : sections, shownFolderIds, shownWorktree),
    [query, sections, shownFolderIds, shownWorktree],
  );
  const shownArchived = React.useMemo(
    () => scopeSections(archivedSections, shownFolderIds, shownWorktree),
    [archivedSections, shownFolderIds, shownWorktree],
  );
  const projects = React.useMemo(
    () => sections.map((section) => section.project).filter((project) => project.id !== HOME_PROJECT_ID),
    [sections],
  );
  const homeDirectory = useDirectoryStore((state) => state.homeDirectory);
  const shownDirectories = React.useMemo(
    () => scopeDirectories(projects, worktreesByProject, homeDirectory, shownFolderIds, shownWorktree),
    [homeDirectory, projects, shownFolderIds, shownWorktree, worktreesByProject],
  );
  const space = isWorkspace ? projects.find((project) => project.id === spaceId) : undefined;

  React.useEffect(() => {
    if (!spaceId) return;
    const project = projects.find((candidate) => candidate.id === spaceId);
    if (!project) {
      useSidebarSpaceStore.getState().clearSpaceSelection();
    } else if (worktreePath && !worktreesByProject.get(project.normalizedPath)?.some((worktree) => normalizePath(worktree.path) === normalizePath(worktreePath))) {
      useSidebarSpaceStore.getState().clearSelectedWorktree();
      toast.warning('The selected worktree is no longer available. Showing the project checkout instead.');
    }
  }, [projects, spaceId, worktreePath, worktreesByProject]);

  const openSpace = (project: SidebarProject | null, worktree: string | null) => {
    if (!project) {
      useSidebarSpaceStore.getState().clearSpaceSelection();
      return;
    }
    useSidebarSpaceStore.getState().selectWorktree(project.id, worktree);
    useProjectsStore.getState().setActiveProjectIdOnly(project.id);
    const directory = worktree ?? project.normalizedPath;
    const first = firstOpenSession(scopeSections(sections, project.id, worktree));
    if (first) actions.select(first.session.id, directory, { keepPanelOpen: true });
    else actions.newSession({ selectedProjectId: project.id, directoryOverride: directory });
  };

  const openSettings = (page?: string) => {
    const ui = useUIStore.getState();
    onNavigateAway?.();
    if (mobileAppActions) {
      mobileAppActions.openSettings(page);
      return;
    }
    if (page) ui.setSettingsPage(page);
    ui.setSettingsDialogOpen(true);
  };
  const openDraftInFolder = React.useCallback((projectId: string, directory: string) => {
    useSessionUIStore.getState().openNewSessionDraft({ selectedProjectId: projectId, directoryOverride: directory });
  }, []);

  return (
    <SidebarContext.Provider value={sidebar}>
      {/* Header and action tooltips; session rows have none. */}
      <TooltipProvider delay={400} closeDelay={150} timeout={600}>
        <div data-session-sidebar="" className="relative flex h-full flex-col overflow-x-hidden text-foreground">
          <FolderSession sections={sections} select={actions.select} openDraft={openDraftInFolder} />
          {mobileVariant ? null : <SidebarNav onNewSession={() => actions.newSession()} />}
          <SidebarHeader
            search={{ text: searchText, setText: setSearchText, matches: query ? countSessions(shown) : null }}
            folderFilter={isWorkspace || isOneFolder ? null : {
              options: filterOptions,
              selected: selectedFilter,
              onSelect: (id) => {
                const next = id === FOLDER_FILTER_ALL
                  ? []
                  : folderFilter.includes(id)
                    ? folderFilter.filter((selectedId) => selectedId !== id)
                    : [...folderFilter, id];
                setFolderFilter(next);
                writeFolderFilter(next);
              },
            }}
            offerAddFolder={!(isWorkspace && projects.length > 0)}
            onOpenSettings={openSettings}
          />
          <SidebarConnectionBanner connection={connection} daemonStarting={daemonStarting} />
          {isWorkspace && projects.length > 0 ? (
            <SidebarSpacesBar
              projects={projects}
              worktreesByProject={worktreesByProject}
              onSelect={openSpace}
              onEdit={setEditingFolderId}
              onCloseWorktree={(project, worktree) => setCloseRequest({ project, worktree })}
            />
          ) : null}
          <SidebarSessionList
            viewMode={viewMode}
            isVisible={isVisible}
            scope={JSON.stringify([shownFolderIds, shownWorktree, query])}
            directories={shownDirectories}
            sections={shown}
            archivedSections={shownArchived}
            folder={space ? { projectId: space.id, directory: worktreePath ?? space.normalizedPath } : null}
            onEditFolder={setEditingFolderId}
          />
          {/* Under the list on phones, so the shelves sit right above it. The
              selection bar takes its place. */}
          {mobileVariant && !hasSelection ? (
            <div className="flex shrink-0 flex-col gap-2 px-4 pb-[calc(0.75rem+var(--oc-safe-area-bottom,0px))] pt-2">
              <BackgroundTasksMenu variant="mobile" />
              <Button type="button" variant="solid" size="lg" className="w-full" onClick={() => actions.newSession()}>
                <Icon name="chat-new" className="size-4" />
                New session
              </Button>
            </div>
          ) : null}
          {selecting ? <BulkActionBar isEditingFolder={editingFolder !== null} /> : null}
          {mobileVariant ? null : <SidebarFooter onOpenSettings={openSettings} />}

          <ProjectEditDialog
            project={editingFolder}
            onClose={() => setEditingFolderId(null)}
          />
          <SessionDeleteDialog request={deleteRequest} onClose={() => setDeleteRequest(null)} />
          <WorktreeCloseDialog
            request={closeRequest}
            onCancel={() => setCloseRequest(null)}
            onClosed={({ project, worktree }) => {
              setCloseRequest(null);
              const closed = normalizePath(worktree.path);
              const isOpen = normalizePath(useDirectoryStore.getState().currentDirectory) === closed;
              if (isOpen || normalizePath(worktreePath) === closed) openSpace(project, null);
            }}
          />
        </div>
      </TooltipProvider>
    </SidebarContext.Provider>
  );
};

export const SessionSidebar = React.memo(SessionSidebarComponent);
