import React from 'react';
import { useMobileAppActions } from '@/apps/mobileAppContext';
import { Icon } from '@/components/icon/Icon';
import { ProjectEditDialog } from '@/components/layout/ProjectEditDialog';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { TooltipProvider } from '@/components/ui/tooltip';
import { BackgroundTasksMenu } from '@/components/worktree/BackgroundTasksMenu';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { getSessionDisplayTitle } from '@/lib/chat/sessionTitle';
import type { Session } from '@/lib/chat/types';
import { useDeviceInfo } from '@/lib/device';
import { normalizePath } from '@/lib/pathNormalization';
import { DEFAULT_SIDEBAR_VIEW_MODE, isSidebarViewMode } from '@/lib/sidebarViewMode';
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
import { archiveSessionsWithUndo } from './sidebar/sessionArchive';
import { deleteSessionsAndTell } from './sidebar/sessionDelete';
import { SessionDeleteDialog } from './sidebar/SessionDeleteDialog';
import { SidebarContext, type DeleteRequest, type Sidebar } from './sidebar/sidebarContext';
import { SidebarConnectionBanner } from './sidebar/SidebarConnectionBanner';
import { FOLDER_FILTER_ALL, folderFilterOptions, readFolderFilter, resolveFolderFilter, writeFolderFilter } from './sidebar/sidebarFolderFilter';
import { SidebarFooter } from './sidebar/SidebarFooter';
import { SidebarHeader } from './sidebar/SidebarHeader';
import { SidebarNav } from './sidebar/SidebarNav';
import { countSessions, firstOpenSession, scopeSections, searchSections } from './sidebar/sidebarSections';
import { SidebarSessionList } from './sidebar/SidebarSessionList';
import { SidebarSpacesBar } from './sidebar/SidebarSpacesBar';
import { HOME_PROJECT_ID, type SidebarProject } from './sidebar/types';
import { WorktreeCloseDialog, type WorktreeCloseRequest } from './sidebar/WorktreeCloseDialog';

interface SessionSidebarProps {
  isVisible?: boolean;
  mobileVariant?: boolean;
  onSessionSelected?: (sessionId: string) => void;
  onNavigateAway?: () => void;
  allowReselect?: boolean;
}

/** On phones the sidebar covers the chat, so going to the chat closes it. */
const showChat = (mobileVariant: boolean) => {
  const ui = useUIStore.getState();
  ui.closeMainSurfaces();
  if (!mobileVariant) return;
  ui.setActiveMainTab('chat');
  ui.setSessionSwitcherOpen(false);
};

/** The forks of a session, and theirs. */
const forksOf = (sessions: readonly Session[], sessionId: string): Session[] => {
  const forks = sessions.filter((session) => session.parentID === sessionId);
  return [...forks, ...forks.flatMap((fork) => forksOf(sessions, fork.id))];
};

const SessionSidebarComponent: React.FC<SessionSidebarProps> = ({
  isVisible = true,
  mobileVariant = false,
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

  const { isTablet } = useDeviceInfo();
  const mobileAppActions = useMobileAppActions();
  const storedViewMode = useUIStore((state) => state.sidebarViewMode);
  const viewMode = isSidebarViewMode(storedViewMode) ? storedViewMode : DEFAULT_SIDEBAR_VIEW_MODE;
  const isWorkspace = viewMode === 'workspace';
  const debouncedText = useDebouncedValue(searchText, 120);
  // Opening a session or closing the field ends the search at once.
  const query = searchText === null ? '' : (debouncedText ?? '').trim().toLowerCase();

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
        const { mobileVariant, allowReselect, onSessionSelected } = latestRef.current;
        const ui = useSessionUIStore.getState();
        const isNew = ui.currentSessionId !== sessionId;
        showChat(mobileVariant);
        setSearchText(null);
        if (isNew) {
          streamPerfMark('navigation.session_state_set');
          ui.setCurrentSession(sessionId, directory);
        }
        if (!keepPanelOpen && (isNew || allowReselect)) onSessionSelected?.(sessionId);
      },
      archive: (session) => {
        const forkIds = forksOf(latestRef.current.openSessions, session.id).map((fork) => fork.id);
        void archiveSessionsWithUndo(
          [{ sessionId: session.id, directory: session.directory ?? null, forkIds }],
          { title: getSessionDisplayTitle(session, 'Untitled session') },
        );
      },
      remove: (session, { skipConfirm = false } = {}) => {
        const forks = forksOf(latestRef.current.openSessions, session.id);
        const run = () => void deleteSessionsAndTell([session.id, ...forks.map((fork) => fork.id)]);
        if (skipConfirm) {
          run();
          return;
        }
        const withForks = forks.length > 0 ? ` and its ${forks.length} ${forks.length === 1 ? 'sub-task' : 'sub-tasks'}` : '';
        confirmDelete({
          title: 'Delete session?',
          description: `"${getSessionDisplayTitle(session)}"${withForks} will be permanently deleted.`,
          run,
        });
      },
      newSession: (options) => {
        showChat(latestRef.current.mobileVariant);
        useSessionUIStore.getState().openNewSessionDraft(options);
        latestRef.current.onNavigateAway?.();
      },
    };
  }, []);
  const sidebar = React.useMemo<Sidebar>(() => ({
    ...actions,
    query,
    mobileVariant,
    alwaysShowActions: mobileVariant || isTablet,
    allowQuickArchive: !mobileVariant && !isTablet,
  }), [actions, isTablet, mobileVariant, query]);

  // Workspace shows the folder picked in its bar; the other views filter by folder.
  const spaceId = useSidebarSpaceStore((state) => state.selectedSpaceId);
  const worktreePath = useSidebarSpaceStore((state) => state.selectedWorktreePath);
  const filterOptions = React.useMemo(() => folderFilterOptions(sections, archivedSections), [archivedSections, sections]);
  const selectedFilter = resolveFolderFilter(folderFilter, filterOptions);
  const shownFolderId = isWorkspace ? spaceId : selectedFilter.id === FOLDER_FILTER_ALL ? null : selectedFilter.id;
  const shownWorktree = isWorkspace ? worktreePath : undefined;
  const shown = React.useMemo(
    () => scopeSections(query ? searchSections(sections, query) : sections, shownFolderId, shownWorktree),
    [query, sections, shownFolderId, shownWorktree],
  );
  const shownArchived = React.useMemo(
    () => scopeSections(archivedSections, shownFolderId, shownWorktree),
    [archivedSections, shownFolderId, shownWorktree],
  );
  const projects = React.useMemo(
    () => sections.map((section) => section.project).filter((project) => project.id !== HOME_PROJECT_ID),
    [sections],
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
    if (mobileVariant) ui.setSessionSwitcherOpen(false);
    onNavigateAway?.();
    if (mobileAppActions) {
      mobileAppActions.openSettings(page);
      return;
    }
    if (page) ui.setSettingsPage(page);
    ui.setSettingsDialogOpen(true);
  };
  const openDraftInFolder = React.useCallback((projectId: string, directory: string) => {
    if (latestRef.current.mobileVariant) showChat(true);
    useSessionUIStore.getState().openNewSessionDraft({ selectedProjectId: projectId, directoryOverride: directory });
  }, []);
  const startSession = () => {
    useUIStore.getState().setActiveMainTab('chat');
    actions.newSession();
  };

  return (
    <SidebarContext.Provider value={sidebar}>
      {/* Header and action tooltips; session rows have none. */}
      <TooltipProvider delay={400} closeDelay={150} timeout={600}>
        <div data-session-sidebar="" className="relative flex h-full flex-col overflow-x-hidden text-foreground">
          <FolderSession sections={sections} select={actions.select} openDraft={openDraftInFolder} />
          {mobileVariant ? null : <SidebarNav onNewSession={startSession} />}
          <SidebarHeader
            search={{ text: searchText, setText: setSearchText, matches: query ? countSessions(shown) : null }}
            folderFilter={isWorkspace ? null : {
              options: filterOptions,
              selected: selectedFilter,
              onSelect: (id) => { setFolderFilter(id); writeFolderFilter(id); },
            }}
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
              <Button type="button" size="lg" className="w-full" onClick={startSession}>
                <Icon name="chat-new" className="size-4" />
                New session
              </Button>
            </div>
          ) : null}
          {selecting ? <BulkActionBar /> : null}
          {mobileVariant ? null : <SidebarFooter onOpenSettings={openSettings} />}

          <ProjectEditDialog
            open={editingFolder !== null}
            onOpenChange={(open) => { if (!open) setEditingFolderId(null); }}
            project={editingFolder}
            onSave={({ label, defaultModel }) => useProjectsStore.getState().updateProjectMeta(editingFolderId!, { label, defaultModel: defaultModel ?? null })}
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
