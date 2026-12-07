/* eslint-disable */
import React from 'react';
import type { Session } from '@/lib/chat/types';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import { BackgroundTasksMenu } from '@/components/worktree/BackgroundTasksMenu';
import { useDeviceInfo } from '@/lib/device';
import { sessionEvents } from '@/lib/sessionEvents';
import { formatDirectoryName, cn } from '@/lib/utils';
import { isGlobalSessionDirectory } from '@/sync/global-session-directory';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { catalogLiveSessionIdsKey } from '@/sync/pi-session-catalog';
import { buildKnownSessionDirectories } from '@/sync/known-session-directories';
import { useCatalogUiSessions } from '@/sync/sync-context';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useUIStore } from '@/stores/useUIStore';
import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';
import { useGitStore, useGitAllBranches, useGitRepoStatusMap } from '@/stores/useGitStore';
import { buildAvailableWorktreesByProject, useWorktreeStore } from '@/stores/useWorktreeStore';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useSessionFoldersStore } from '@/stores/useSessionFoldersStore';
import { useSidebarSpaceStore } from '@/stores/useSidebarSpaceStore';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { isSidebarViewMode, type SidebarViewMode } from '@/lib/sidebarViewMode';
import { resolveTimelineWeekStart } from './sidebar/timelineBuckets';
import { useTimelineBoundaries } from './sidebar/hooks/useTimelineBoundaries';
import { useGroupOrdering } from './sidebar/hooks/useGroupOrdering';
import { countSectionSearchMatches, useSessionSidebarSections } from './sidebar/hooks/useSessionSidebarSections';
import {
  FOLDER_FILTER_ALL,
  FOLDER_FILTER_HOME,
  applyFolderFilter,
  buildFolderFilterOptions,
  readFolderFilter,
  resolveFolderFilter,
  writeFolderFilter,
} from './sidebar/sidebarFolderFilter';
import { useArchivedShelfItems } from './sidebar/hooks/useArchivedShelfItems';
import { ProjectSessionSelectionEffect } from './sidebar/hooks/useProjectSessionSelection';
import { useSessionGrouping } from './sidebar/hooks/useSessionGrouping';
import { canShowQuickArchiveAction } from './sidebar/sessionQuickActions';
import { useSessionSearchEffects } from './sidebar/hooks/useSessionSearchEffects';
import { useSessionActions } from './sidebar/hooks/useSessionActions';
import { useSidebarPersistence } from './sidebar/hooks/useSidebarPersistence';
import { useProjectRepoStatus } from './sidebar/hooks/useProjectRepoStatus';
import { useProjectSessionLists } from './sidebar/hooks/useProjectSessionLists';
import { useAuthoritativeSessionCleanup } from './sidebar/hooks/useAuthoritativeSessionCleanup';
import { createSessionOwnershipIndex } from './sidebar/sessionOwnership';
import { SessionGroupSection } from './sidebar/SessionGroupSection';
import { SidebarHeader } from './sidebar/SidebarHeader';
import { SidebarNav } from './sidebar/SidebarNav';
import { SidebarSpacesBar } from './sidebar/SidebarSpacesBar';
import { SidebarFooter } from './sidebar/SidebarFooter';
import { isKnownActiveSessionDirectory } from './sidebar/sessionOwnership';
import { SidebarProjectsList } from './sidebar/SidebarProjectsList';
import { SessionNodeItem } from './sidebar/SessionNodeItem';
import type { SessionNodeRenderExtras } from './sidebar/sessionNodeItemUtils';
import { useUpdateStore } from '@/stores/useUpdateStore';
import { useShallow } from 'zustand/react/shallow';
import type { SortableDragHandleProps } from './sidebar/sortableItems';
import type {
  BulkDeleteSessionsConfirmState,
  CloseWorktreeConfirmState,
  DeleteFolderConfirmState,
  DeleteSessionConfirmState,
} from './sidebar/ConfirmDialogs';
import { SidebarDialogs } from './sidebar/SidebarDialogs';
import { ProjectAggregateStatusIndicator } from './sidebar/ProjectAggregateStatusIndicator';
import { useSidebarProjectMetadata } from './sidebar/hooks/useSidebarProjectMetadata';
import { BulkActionBar } from './sidebar/BulkActionBar';
import { useSidebarBulkActions } from './sidebar/hooks/useSidebarBulkActions';
import { useSessionDisplayStore } from '@/stores/useSessionDisplayStore';
import { type SessionGroup, type SessionNode } from './sidebar/types';
import { useSessionPinnedStore } from '@/stores/useSessionPinnedStore';
import {
  getProjectLabel,
  normalizePath,
  selectExpandedParentKeysForContext,
  toggleExpandedParentKey,
} from './sidebar/utils';
import { SidebarSessionLikeButton } from './sidebar/sidebarRowChrome';
import {
  createSessionLifecycleComparator,
  EMPTY_SESSION_ORDER_RANKS,
  orderSessionsByLifecycleScopes,
  useSessionOrderingStore,
} from '@/sync/session-ordering';
import {
  resolveGlobalSessionDirectory,
} from '@/lib/chat/sessionDirectory';
import { useNotificationStore } from '@/sync/notification-store';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useMobileAppActions } from '@/apps/mobileAppContext';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { streamPerfCount, streamPerfMark } from '@/stores/utils/streamDebug';
import { runBackgroundNetworkTask } from '@/lib/background-network';

const PROJECT_COLLAPSE_STORAGE_KEY = 'oc.sessions.projectCollapse';
const GROUP_ORDER_STORAGE_KEY = 'oc.sessions.groupOrder';
const GROUP_COLLAPSE_STORAGE_KEY = 'oc.sessions.groupCollapse';
const PROJECT_ACTIVE_SESSION_STORAGE_KEY = 'oc.sessions.activeSessionByProject';
// v3 holds composite "${renderContext}:${active|archived}:${sessionId}"
// entries so the same session in different render contexts (e.g. "Recent"
// and a project's root) has independent expand state. Older expansion state
// mixed contexts and is intentionally not migrated.
const SESSION_EXPANDED_STORAGE_KEY = 'oc.sessions.expandedParents.v3';

const SIDEBAR_PR_NO_PR_RETRY_MS = 5 * 60_000;

const EMPTY_SUBTREE_SET: Set<string> = new Set();
const EMPTY_STRING_ARRAY: string[] = [];

const useStableRenderCallback = <Args extends unknown[], Return>(handler: (...args: Args) => Return): ((...args: Args) => Return) => {
  const handlerRef = React.useRef(handler);
  handlerRef.current = handler;
  return React.useCallback((...args: Args) => handlerRef.current(...args), []);
};

interface SessionSidebarProps {
  isVisible?: boolean;
  mobileVariant?: boolean;
  onSessionSelected?: (sessionId: string) => void;
  onNavigateAway?: () => void;
  allowReselect?: boolean;
  hideDirectoryControls?: boolean;
  showOnlyMainWorkspace?: boolean;
}

const SessionSidebarComponent: React.FC<SessionSidebarProps> = ({
  isVisible = true,
  mobileVariant = false,
  onSessionSelected,
  onNavigateAway,
  allowReselect = false,
  hideDirectoryControls = false,
  showOnlyMainWorkspace = false,
}) => {
  streamPerfMark('react.session_sidebar_render');
  streamPerfCount('ui.session_sidebar.render');
  streamPerfCount(`ui.session_sidebar.render.${mobileVariant ? 'mobile' : 'desktop'}`);
  streamPerfCount(`ui.session_sidebar.render.${isVisible ? 'visible' : 'hidden'}`);
  const [isSessionSearchOpen, setIsSessionSearchOpen] = React.useState(false);
  const [sessionSearchQuery, setSessionSearchQuery] = React.useState('');
  const sessionSearchContainerRef = React.useRef<HTMLDivElement | null>(null);
  const sessionSearchInputRef = React.useRef<HTMLInputElement | null>(null);
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [editTitle, setEditTitle] = React.useState('');
  const [editingProjectDialogId, setEditingProjectDialogId] = React.useState<string | null>(null);
  const [expandedParents, setExpandedParents] = React.useState<Set<string>>(new Set());
  const safeStorage = React.useMemo(() => getDeferredSafeStorage(), []);
  const [collapsedProjects, setCollapsedProjects] = React.useState<Set<string>>(new Set());
  const selectedSpaceId = useSidebarSpaceStore((state) => state.selectedSpaceId);
  const selectedWorktreePath = useSidebarSpaceStore((state) => state.selectedWorktreePath);

  const [projectRepoStatus, setProjectRepoStatus] = React.useState<Map<string, boolean | null>>(new Map());
  const [visibleSessionCountByGroup, setVisibleSessionCountByGroup] = React.useState<Map<string, number>>(new Map());
  const [updateDialogOpen, setUpdateDialogOpen] = React.useState(false);
  const [openSidebarMenuKey, setOpenSidebarMenuKey] = React.useState<string | null>(null);
  const [renamingFolderId, setRenamingFolderId] = React.useState<string | null>(null);
  const [renameFolderDraft, setRenameFolderDraft] = React.useState('');
  const [deleteSessionConfirm, setDeleteSessionConfirm] = React.useState<DeleteSessionConfirmState>(null);
  const [deleteFolderConfirm, setDeleteFolderConfirm] = React.useState<DeleteFolderConfirmState>(null);
  const [closeWorktreeConfirm, setCloseWorktreeConfirm] = React.useState<CloseWorktreeConfirmState>(null);
  const [bulkDeleteConfirm, setBulkDeleteConfirm] = React.useState<BulkDeleteSessionsConfirmState>(null);
  const pinnedSessionIds = useSessionPinnedStore((state) => state.ids);
  const sessionOrderRanks = useSessionOrderingStore(React.useCallback(
    (state) => isVisible ? state.rankById : EMPTY_SESSION_ORDER_RANKS,
    [isVisible],
  ));
  const catalogLiveKey = usePiSessionSnapshot((state) => (
    isVisible ? catalogLiveSessionIdsKey(state.catalog) : ''
  ), undefined, 'catalog');
  const activeSessionIds = React.useMemo(
    () => (catalogLiveKey ? catalogLiveKey.split('|') : EMPTY_STRING_ARRAY),
    [catalogLiveKey],
  );
  const activeSessionIdSet = React.useMemo(() => new Set(activeSessionIds), [activeSessionIds]);
  const unreadSessionIds = useNotificationStore(useShallow(
    (state) => isVisible
      ? Object.entries(state.index.session.unseenCount)
        .filter(([, count]) => count > 0)
        .map(([sessionId]) => sessionId)
        .sort()
      : EMPTY_STRING_ARRAY,
  ));
  const unreadSessionIdSet = React.useMemo(() => new Set(unreadSessionIds), [unreadSessionIds]);
  const togglePinnedSession = useSessionPinnedStore((state) => state.toggle);
  const [collapsedGroups, setCollapsedGroups] = React.useState<Set<string>>(() => {
    try {
      const raw = getDeferredSafeStorage().getItem(GROUP_COLLAPSE_STORAGE_KEY);
      if (!raw) {
        return new Set();
      }
      const parsed = JSON.parse(raw) as string[];
      return new Set(Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : []);
    } catch {
      return new Set();
    }
  });
  const [groupOrderByProject, setGroupOrderByProject] = React.useState<Map<string, string[]>>(() => {
    try {
      const raw = getDeferredSafeStorage().getItem(GROUP_ORDER_STORAGE_KEY);
      if (!raw) {
        return new Map();
      }
      const parsed = JSON.parse(raw) as Record<string, string[]>;
      const next = new Map<string, string[]>();
      Object.entries(parsed).forEach(([projectId, order]) => {
        if (Array.isArray(order)) {
          next.set(projectId, order.filter((item) => typeof item === 'string'));
        }
      });
      return next;
    } catch {
      return new Map();
    }
  });
  const initialActiveSessionByProject = React.useMemo<Map<string, string>>(() => {
    try {
      const raw = getDeferredSafeStorage().getItem(PROJECT_ACTIVE_SESSION_STORAGE_KEY);
      if (!raw) {
        return new Map();
      }
      const parsed = JSON.parse(raw) as Record<string, string>;
      const next = new Map<string, string>();
      Object.entries(parsed).forEach(([projectId, sessionId]) => {
        if (typeof sessionId === 'string' && sessionId.length > 0) {
          next.set(projectId, sessionId);
        }
      });
      return next;
    } catch {
      return new Map();
    }
  }, []);
  const persistActiveSessionByProject = React.useCallback((value: Map<string, string>) => {
    try {
      safeStorage.setItem(PROJECT_ACTIVE_SESSION_STORAGE_KEY, JSON.stringify(Object.fromEntries(value.entries())));
    } catch { /* ignored */ }
  }, [safeStorage]);

  const [projectRootBranches, setProjectRootBranches] = React.useState<Map<string, string>>(new Map());
  const ignoreIntersectionUntil = React.useRef<number>(0);

  const homeDirectory = useDirectoryStore((state) => state.homeDirectory);
  const currentDirectory = useDirectoryStore((state) => state.currentDirectory);

  const projects = useProjectsStore((state) => state.projects);
  const activeProjectId = useProjectsStore((state) => state.activeProjectId);
  const removeProject = useProjectsStore((state) => state.removeProject);
  const setActiveProjectIdOnly = useProjectsStore((state) => state.setActiveProjectIdOnly);
  const updateProjectMeta = useProjectsStore((state) => state.updateProjectMeta);
  const reorderProjects = useProjectsStore((state) => state.reorderProjects);

  const setActiveMainTab = useUIStore((state) => state.setActiveMainTab);
  const showAllAgentResponses = useUIStore((state) => state.showAllAgentResponses);
  const setShowAllAgentResponses = useUIStore((state) => state.setShowAllAgentResponses);
  const setSettingsDialogOpen = useUIStore((state) => state.setSettingsDialogOpen);
  const setSettingsPage = useUIStore((state) => state.setSettingsPage);
  const toggleHelpDialog = useUIStore((state) => state.toggleHelpDialog);
  const setSessionSwitcherOpen = useUIStore((state) => state.setSessionSwitcherOpen);
  const setArchivePageOpen = useUIStore((state) => state.setArchivePageOpen);
  const showDeletionDialog = useUIStore((state) => state.showDeletionDialog);
  const setShowDeletionDialog = useUIStore((state) => state.setShowDeletionDialog);
  const storedSidebarViewMode = useUIStore((state) => state.sidebarViewMode);
  const sidebarViewMode: SidebarViewMode =
    hideDirectoryControls || showOnlyMainWorkspace || !isSidebarViewMode(storedSidebarViewMode)
      ? 'workspace'
      : storedSidebarViewMode;
  const weekStartPreference = useUIStore((state) => state.weekStartPreference);
  const timelineWeekStart = React.useMemo(() => resolveTimelineWeekStart(weekStartPreference), [weekStartPreference]);
  const timelineBoundaries = useTimelineBoundaries(isVisible && sidebarViewMode === 'timeline', timelineWeekStart);
  const stickyZoneHeaders = useSessionDisplayStore((state) => state.stickyZoneHeaders);

  const debouncedSessionSearchQuery = useDebouncedValue(sessionSearchQuery, 120);
  const normalizedSessionSearchQuery = React.useMemo(
    () => debouncedSessionSearchQuery.trim().toLowerCase(),
    [debouncedSessionSearchQuery],
  );

  const hasSessionSearchQuery = normalizedSessionSearchQuery.length > 0;

  // Session Folders store
  const collapsedFolderIds = useSessionFoldersStore((state) => state.collapsedFolderIds);
  const foldersMap = useSessionFoldersStore((state) => state.foldersMap);
  const getFoldersForScope = useSessionFoldersStore((state) => state.getFoldersForScope);
  const createFolder = useSessionFoldersStore((state) => state.createFolder);
  const renameFolder = useSessionFoldersStore((state) => state.renameFolder);
  const deleteFolder = useSessionFoldersStore((state) => state.deleteFolder);
  const addSessionToFolder = useSessionFoldersStore((state) => state.addSessionToFolder);
  const addSessionsToFolder = useSessionFoldersStore((state) => state.addSessionsToFolder);
  const removeSessionFromFolder = useSessionFoldersStore((state) => state.removeSessionFromFolder);
  const removeSessionsFromFolders = useSessionFoldersStore((state) => state.removeSessionsFromFolders);
  const toggleFolderCollapse = useSessionFoldersStore((state) => state.toggleFolderCollapse);
  const getSessionFolderId = useSessionFoldersStore((state) => state.getSessionFolderId);

  useSessionSearchEffects({
    enabled: isVisible,
    isSessionSearchOpen,
    setIsSessionSearchOpen,
    sessionSearchInputRef,
    sessionSearchContainerRef,
  });

  const gitBranches = useGitAllBranches(isVisible);

  const { git } = useRuntimeAPIs();
  const piConnection = usePiSessionSnapshot((state) => state.connection, undefined, 'chrome');
  const catalogReady = usePiSessionSnapshot((state) => {
    for (const status of state.catalog.listStatusByDirectory.values()) {
      if (status === 'ready') return true;
    }
    return false;
  }, undefined, 'catalog');
  const catalogSessions = useCatalogUiSessions({ archived: false });
  const archivedSessions = useCatalogUiSessions({ archived: true });
  const setCurrentSession = useSessionUIStore((state) => state.setCurrentSession);
  const updateSessionTitle = useSessionUIStore((state) => state.updateSessionTitle);
  const shareSession = useSessionUIStore((state) => state.shareSession);
  const unshareSession = useSessionUIStore((state) => state.unshareSession);
  // sessionAttentionStates removed — now using notification-store directly in SessionNodeItem
  const worktreeProjects = useWorktreeStore((state) => state.projects);
  const refreshWorktreeProject = useWorktreeStore((state) => state.refreshProject);
  const availableWorktreesByProject = React.useMemo(
    () => buildAvailableWorktreesByProject(projects, { projects: worktreeProjects }),
    [projects, worktreeProjects],
  );
  const worktreeErrorsByProject = React.useMemo(() => {
    const errors = new Map<string, string>();
    for (const project of projects) {
      const projectPath = normalizePath(project.path);
      if (!projectPath) continue;
      const error = worktreeProjects.get(projectPath)?.error;
      if (error) errors.set(projectPath, error);
    }
    return errors;
  }, [projects, worktreeProjects]);
  React.useEffect(() => {
    if (!selectedSpaceId) return;
    const project = projects.find((candidate) => candidate.id === selectedSpaceId);
    if (!project) {
      useSidebarSpaceStore.getState().clearSpaceSelection();
      return;
    }
    if (!selectedWorktreePath) return;
    const stillAvailable = (availableWorktreesByProject.get(normalizePath(project.path) ?? project.path) ?? [])
      .some((worktree) => normalizePath(worktree.path) === normalizePath(selectedWorktreePath));
    if (!stillAvailable) {
      useSidebarSpaceStore.getState().clearSelectedWorktree();
      toast.warning('The selected worktree is no longer available. Showing the project checkout instead.');
    }
  }, [availableWorktreesByProject, projects, selectedSpaceId, selectedWorktreePath]);
  const openNewSessionDraft = useSessionUIStore((state) => state.openNewSessionDraft);
  // The sidebar tree's +-buttons (project / group / folder) open a draft but,
  // unlike selecting an existing session, don't navigate. VS Code's compact view
  // is driven by the pichamber:navigate event, so switch to chat explicitly
  // (a no-op in the expanded side-by-side layout, which is always showing chat).
  const openNewSessionDraftFromTree = React.useCallback<typeof openNewSessionDraft>((options) => {
    // Starting a draft always leaves any full-page surface, even when a
    // draft was already open (no store transition fires in that case).
    useUIStore.getState().closeMainSurfaces();
    openNewSessionDraft(options);
    onNavigateAway?.();
  }, [onNavigateAway, openNewSessionDraft]);
  const updateStore = useUpdateStore(useShallow((s) => ({
    checkForUpdates: s.checkForUpdates,
    available: s.available,
    runtimeType: s.runtimeType,
    info: s.info,
    downloading: s.downloading,
    downloaded: s.downloaded,
    progress: s.progress,
    error: s.error,
    downloadUpdate: s.downloadUpdate,
    restartToUpdate: s.restartToUpdate,
  })));

  const knownSessionDirectories = React.useMemo(
    () => buildKnownSessionDirectories(projects, availableWorktreesByProject, { includeWorktrees: true }),
    [availableWorktreesByProject, projects],
  );

  const sessions = React.useMemo(() => {
    return catalogSessions.filter((session) => isKnownActiveSessionDirectory(session, knownSessionDirectories, {
      allowUnknownDirectory: true,
      allowEmptyDirectorySet: true,
      homeDirectory,
    }));
  }, [catalogSessions, homeDirectory, knownSessionDirectories]);

  const persistenceSessions = React.useMemo(
    () => [...sessions, ...archivedSessions],
    [archivedSessions, sessions],
  );

  const runtimeKey = getRuntimeKey();
  const projectWorktreeDiscoveryKey = React.useMemo(
    () => `${runtimeKey}|${projects
      .map((project) => `${project.id}:${normalizePath(project.path) ?? ''}`)
      .join('|')}`,
    [projects, runtimeKey],
  );
  const worktreeTopologyState = React.useMemo(() => {
    const unresolved = new Set<string>();
    let complete = true;
    for (const project of projects) {
      const projectPath = normalizePath(project.path);
      if (!projectPath) continue;
      const status = worktreeProjects.get(projectPath)?.status ?? 'idle';
      if (status === 'failed') unresolved.add(projectPath);
      if (status === 'idle' || status === 'loading') complete = false;
    }
    return { complete, unresolved };
  }, [projects, worktreeProjects]);
  const resolvedWorktreeTopologyKey = worktreeTopologyState.complete ? projectWorktreeDiscoveryKey : null;
  const isWorktreeTopologyLoading = !worktreeTopologyState.complete;
  const unresolvedWorktreeProjectPaths: ReadonlySet<string> = worktreeTopologyState.unresolved;

  const { isTablet } = useDeviceInfo();
  const alwaysShowSidebarActions = mobileVariant || isTablet;
  // Touch/tablet rows expose management through the always-visible menu and
  // its press-and-hold context menu. Only a pointer-oriented desktop gets the
  // one-click archive action that replaces the row timestamp on hover.
  const allowQuickArchiveAction = canShowQuickArchiveAction({ mobileVariant, isTablet });

  const {
    buildGroupSearchText,
    filterSessionNodesForSearch,
    buildGroupedSessions,
  } = useSessionGrouping({
    homeDirectory,
    pinnedSessionIds,
    sessionOrderRanks,
    gitBranches,
  });

  const { scheduleCollapsedProjectsPersist } = useSidebarPersistence({
    safeStorage,
    keys: {
      sessionExpanded: SESSION_EXPANDED_STORAGE_KEY,
      projectCollapse: PROJECT_COLLAPSE_STORAGE_KEY,
      groupOrder: GROUP_ORDER_STORAGE_KEY,
      groupCollapse: GROUP_COLLAPSE_STORAGE_KEY,
    },
    groupOrderByProject,
    collapsedGroups,
    setExpandedParents,
    setCollapsedProjects,
  });

  const orderedSessions = React.useMemo(() => {
    return orderSessionsByLifecycleScopes(sessions, pinnedSessionIds, sessionOrderRanks);
  }, [pinnedSessionIds, sessionOrderRanks, sessions]);

  // Reuse the index while the ordered IDs stay unchanged.
  // Without this, a fresh `orderedSessions` array (cheap to rebuild) would
  // still hand a new Map identity to the entire SessionGroupSection
  // memo chain, invalidating sourceGroupNodes, nodeBySessionId, and the
  // rest of the down-stream useMemo chain.
  const sessionOrderSignature = React.useMemo(
    () => orderedSessions.map((session) => session.id).join('|'),
    [orderedSessions],
  );

  const sessionOrderIndexRef = React.useRef<{ signature: string; map: Map<string, number> } | null>(null);
  const sessionOrderIndex = React.useMemo(() => {
    const cached = sessionOrderIndexRef.current;
    if (cached && cached.signature === sessionOrderSignature) {
      return cached.map;
    }
    const next = new Map(orderedSessions.map((session, index) => [session.id, index]));
    sessionOrderIndexRef.current = { signature: sessionOrderSignature, map: next };
    return next;
  }, [orderedSessions, sessionOrderSignature]);

  const childrenMap = React.useMemo(() => {
    const map = new Map<string, Session[]>();
    orderedSessions.forEach((session) => {
      const parentID = (session as Session & { parentID?: string | null }).parentID;
      if (!parentID) {
        return;
      }
      const collection = map.get(parentID) ?? [];
      collection.push(session);
      map.set(parentID, collection);
    });
    const compare = createSessionLifecycleComparator(pinnedSessionIds, sessionOrderRanks);
    map.forEach((list) => list.sort(compare));
    return map;
  }, [orderedSessions, pinnedSessionIds, sessionOrderRanks]);

  const emptyState = React.useMemo(() => (
    <SidebarSessionLikeButton
      icon="chat-new"
      mobileVariant={mobileVariant}
      onClick={() => openNewSessionDraftFromTree()}
    >
      {"New session"}
    </SidebarSessionLikeButton>
  ), [mobileVariant, openNewSessionDraftFromTree]);

  const editingProject = React.useMemo(
    () => projects.find((project) => project.id === editingProjectDialogId) ?? null,
    [projects, editingProjectDialogId],
  );

  const handleSaveProjectEdit = React.useCallback((data: {
    label: string;
    defaultModel: string | null;
  }) => {
    if (!editingProjectDialogId) {
      return;
    }
    updateProjectMeta(editingProjectDialogId, {
      label: data.label,
      defaultModel: data.defaultModel ?? null,
    });
  }, [editingProjectDialogId, updateProjectMeta]);

  const handleOpenUpdateDialog = React.useCallback(() => {
    const current = useUpdateStore.getState();
    if (current.available && current.info) {
      setUpdateDialogOpen(true);
      return;
    }

    void updateStore.checkForUpdates().then(() => {
      const { available, error } = useUpdateStore.getState();
      if (error) {
        toast.error("Failed to check for updates", { description: error });
        return;
      }
      if (!available) {
        toast.success("You are on the latest version");
        return;
      }
      setUpdateDialogOpen(true);
    });
  }, [ updateStore]);

  const mobileAppActions = useMobileAppActions();
  const handleOpenSettings = React.useCallback(() => {
    if (mobileVariant) {
      setSessionSwitcherOpen(false);
    }
    onNavigateAway?.();
    if (mobileAppActions?.openSettings) {
      mobileAppActions.openSettings();
      return;
    }
    setSettingsDialogOpen(true);
  }, [mobileAppActions, mobileVariant, onNavigateAway, setSessionSwitcherOpen, setSettingsDialogOpen]);

  const showSidebarUpdateButton =
    updateStore.available &&
    (updateStore.runtimeType === 'desktop' || updateStore.runtimeType === 'web');

  const deleteSession = useSessionUIStore((state) => state.deleteSession);
  const deleteSessions = useSessionUIStore((state) => state.deleteSessions);
  const unarchiveSession = useSessionUIStore((state) => state.unarchiveSession);
  const unarchiveSessions = useSessionUIStore((state) => state.unarchiveSessions);

  const {
    copiedSessionId,
    handleSessionSelect,
    handleSessionDoubleClick,
    handleSaveEdit,
    handleCancelEdit,
    handleShareSession,
    handleCopyShareUrl,
    handleCopySessionId,
    handleUnshareSession,
    handleDeleteSession,
    handleRestoreSession,
    confirmDeleteSession,
  } = useSessionActions({
    mobileVariant,
    allowReselect,
    onSessionSelected,
    isSessionSearchOpen,
    sessionSearchQuery,
    setSessionSearchQuery,
    setIsSessionSearchOpen,
    setActiveMainTab,
    setSessionSwitcherOpen,
    setCurrentSession,
    updateSessionTitle,
    shareSession,
    unshareSession,
    deleteSession,
    deleteSessions,
    unarchiveSession,
    childrenMap,
    showDeletionDialog,
    setDeleteSessionConfirm,
    deleteSessionConfirm,
    setEditingId,
    setEditTitle,
    editingId,
    editTitle,
  });

  const confirmDeleteFolder = React.useCallback(() => {
    if (!deleteFolderConfirm) return;
    const { scopeKey, folderId } = deleteFolderConfirm;
    setDeleteFolderConfirm(null);
    deleteFolder(scopeKey, folderId);
  }, [deleteFolderConfirm, deleteFolder]);

  const handleOpenDirectoryDialog = React.useCallback(() => {
    sessionEvents.requestDirectoryDialog();
  }, []);

  const toggleParent = React.useCallback((expansionKey: string) => {
    setExpandedParents((previous) => {
      const next = toggleExpandedParentKey(previous, expansionKey);
      try {
        safeStorage.setItem(SESSION_EXPANDED_STORAGE_KEY, JSON.stringify(Array.from(next)));
      } catch { /* ignored */ }
      return next;
    });
  }, [safeStorage]);

  const createFolderAndStartRename = React.useCallback(
    (scopeKey: string, parentId?: string | null) => {
      if (!scopeKey) {
        return null;
      }

      if (parentId && collapsedFolderIds.has(parentId)) {
        toggleFolderCollapse(parentId);
      }

      const newFolder = createFolder(scopeKey, "New folder", parentId);
      setRenamingFolderId(newFolder.id);
      setRenameFolderDraft(newFolder.name);
      return newFolder;
    },
    [collapsedFolderIds, toggleFolderCollapse, createFolder],
  );

  const stableHandleSessionSelect = useStableRenderCallback(handleSessionSelect);
  const stableHandleSessionDoubleClick = useStableRenderCallback(handleSessionDoubleClick);
  const stableHandleSaveEdit = useStableRenderCallback(handleSaveEdit);
  const stableHandleCancelEdit = useStableRenderCallback(handleCancelEdit);
  const stableHandleShareSession = useStableRenderCallback(handleShareSession);
  const stableHandleCopyShareUrl = useStableRenderCallback(handleCopyShareUrl);
  const stableHandleCopySessionId = useStableRenderCallback(handleCopySessionId);
  const stableHandleUnshareSession = useStableRenderCallback(handleUnshareSession);
  const stableHandleDeleteSession = useStableRenderCallback(handleDeleteSession);
  const stableHandleRestoreSession = useStableRenderCallback(handleRestoreSession);
  const stableCreateFolderAndStartRename = useStableRenderCallback(createFolderAndStartRename);

  const showMoreGroupSessions = React.useCallback((groupId: string, currentVisibleCount: number) => {
    setVisibleSessionCountByGroup((prev) => {
      const next = new Map(prev);
      next.set(groupId, currentVisibleCount + 7);
      return next;
    });
  }, []);

  const resetGroupSessionLimit = React.useCallback((groupId: string) => {
    setVisibleSessionCountByGroup((prev) => {
      if (!prev.has(groupId)) {
        return prev;
      }
      const next = new Map(prev);
      next.delete(groupId);
      return next;
    });
  }, []);

  const resetProjectSessionLimits = React.useCallback((projectId: string) => {
    setVisibleSessionCountByGroup((prev) => {
      let changed = false;
      const next = new Map(prev);
      const projectGroupPrefix = `${projectId}:`;
      for (const groupId of next.keys()) {
        if (groupId.startsWith(projectGroupPrefix)) {
          next.delete(groupId);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const toggleProject = React.useCallback((projectId: string) => {
    // Ignore intersection events for a short period after toggling
    ignoreIntersectionUntil.current = Date.now() + 150;
    resetProjectSessionLimits(projectId);
    setCollapsedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) {
        next.delete(projectId);
      } else {
        next.add(projectId);
      }
      try {
        safeStorage.setItem(PROJECT_COLLAPSE_STORAGE_KEY, JSON.stringify(Array.from(next)));
      } catch { /* ignored */ }

      // Persist collapse state to server settings (web + desktop local/remote).
      scheduleCollapsedProjectsPersist(next);
      return next;
    });
  }, [resetProjectSessionLimits, safeStorage, scheduleCollapsedProjectsPersist]);

  const previousActiveProjectIdRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    const previous = previousActiveProjectIdRef.current;
    previousActiveProjectIdRef.current = activeProjectId;
    if (sidebarViewMode !== 'folder') return;
    if (!previous || !activeProjectId || previous === activeProjectId) return;
    if (collapsedProjects.has(activeProjectId)) {
      toggleProject(activeProjectId);
    }
  }, [activeProjectId, collapsedProjects, sidebarViewMode, toggleProject]);

  const normalizedProjects = React.useMemo(() => {
    return projects
      .map((project) => ({
        ...project,
        normalizedPath: normalizePath(project.path),
      }))
      .filter((project) => Boolean(project.normalizedPath)) as Array<{
        id: string;
        path: string;
        label?: string;
        normalizedPath: string;
        icon?: string;
        color?: string;
        iconImage?: { mime: string; updatedAt: number; source: 'custom' | 'auto' };
        iconBackground?: string;
        addedAt?: number;
        lastOpenedAt?: number;
        sidebarCollapsed?: boolean;
      }>;
  }, [projects]);

  const normalizedProjectPaths = React.useMemo(
    () => normalizedProjects.map((project) => project.normalizedPath),
    [normalizedProjects],
  );

  const gitRepoStatus = useGitRepoStatusMap(isVisible ? normalizedProjectPaths : EMPTY_STRING_ARRAY);

  useProjectRepoStatus({
    enabled: isVisible,
    normalizedProjects,
    gitRepoStatus,
    setProjectRepoStatus,
    setProjectRootBranches,
  });

  const sessionOwnership = React.useMemo(
    () => createSessionOwnershipIndex(
      sessions,
      normalizedProjects,
      availableWorktreesByProject,
      archivedSessions,
      { homeDirectory },
    ),
    [archivedSessions, availableWorktreesByProject, homeDirectory, normalizedProjects, sessions],
  );
  useAuthoritativeSessionCleanup({
    enabled: isVisible,
    hasAuthoritativeGlobalSessions: catalogReady,
    sessions: persistenceSessions,
  });

  const { getSessionsForProject, getArchivedSessionsForProject } = useProjectSessionLists({
    ownership: sessionOwnership,
  });

  // Keep last-known repo status to avoid UI jiggling during project switch
  const lastRepoStatusRef = React.useRef(false);
  if (activeProjectId && projectRepoStatus.has(activeProjectId)) {
    lastRepoStatusRef.current = Boolean(projectRepoStatus.get(activeProjectId));
  }

  const manualProjectOrder = useProjectsStore((state) => state.manualProjectOrder);
  const projectExpandedParentsRef = React.useRef<Set<string>>(new Set());
  const projectExpandedParents = selectExpandedParentKeysForContext(
    projectExpandedParentsRef.current,
    expandedParents,
    'project',
  );
  projectExpandedParentsRef.current = projectExpandedParents;

  const sidebarRenderSources = {
    isVisible,
    mobileVariant,
    onSessionSelected,
    allowReselect,
    hideDirectoryControls,
    showOnlyMainWorkspace,
    isTablet,
    catalogSessions,
    archivedSessions,
    projects,
    activeProjectId,
    manualProjectOrder,
    currentDirectory,
    availableWorktreesByProject,
    pinnedSessionIds,
    sessionOrderRanks,
    foldersMap,
    collapsedFolderIds,
    gitBranches,
    gitRepoStatus,
    updateStore,
    projectRepoStatus,
    projectRootBranches,
    resolvedWorktreeTopologyKey,
    unresolvedWorktreeProjectPaths,
    isSessionSearchOpen,
    sessionSearchQuery,
    editingId,
    editTitle,
    editingProjectDialogId,
    expandedParents,
    collapsedProjects,
    visibleSessionCountByGroup,
    updateDialogOpen,
    openSidebarMenuKey,
    renamingFolderId,
    renameFolderDraft,
    deleteSessionConfirm,
    deleteFolderConfirm,
    bulkDeleteConfirm,
    collapsedGroups,
  };
  const previousSidebarRenderSourcesRef = React.useRef<typeof sidebarRenderSources | null>(null);
  const previousSidebarRenderSources = previousSidebarRenderSourcesRef.current;
  if (previousSidebarRenderSources) {
    let attributed = false;
    for (const source of Object.keys(sidebarRenderSources) as Array<keyof typeof sidebarRenderSources>) {
      if (!Object.is(previousSidebarRenderSources[source], sidebarRenderSources[source])) {
        streamPerfCount(`ui.session_sidebar.source.${source}`);
        attributed = true;
      }
    }
    if (!attributed) {
      streamPerfCount('ui.session_sidebar.source.parent_or_context');
    }
  }
  previousSidebarRenderSourcesRef.current = sidebarRenderSources;

  const sortedProjects = React.useMemo(() => {
    const orderMap = new Map(manualProjectOrder.map((id, index) => [id, index]));
    return [...normalizedProjects].sort((a, b) => (
      (orderMap.get(a.id) ?? Infinity) - (orderMap.get(b.id) ?? Infinity)
    ));
  }, [manualProjectOrder, normalizedProjects]);

  const {
    projectSections,
    groupSearchDataByGroup,
    sectionsForRender,
    flatSectionsForRender,
    searchMatchCount,
  } = useSessionSidebarSections({
    normalizedProjects: sortedProjects,
    getSessionsForProject,
    getArchivedSessionsForProject,
    availableWorktreesByProject,
    projectRepoStatus,
    projectRootBranches,
    lastRepoStatus: lastRepoStatusRef.current,
    buildGroupedSessions,
    hasSessionSearchQuery,
    normalizedSessionSearchQuery,
    filterSessionNodesForSearch,
    buildGroupSearchText,
    foldersMap,
    alwaysIncludeArchived: sidebarViewMode === 'timeline',
  });

  // A home session with no owner: when a project is registered at home, that
  // project owns these sessions and No folder leaves them out.
  const isGlobalSession = React.useCallback(
    (session: Session) => (
      isGlobalSessionDirectory(resolveGlobalSessionDirectory(session), homeDirectory)
      && !sessionOwnership.bySessionId.has(session.id)
    ),
    [homeDirectory, sessionOwnership],
  );

  const allFoldersOnlySection = React.useMemo(() => {
    // Like the folder sections: archived sessions join during a search or in Timeline.
    const includeArchived = hasSessionSearchQuery || sidebarViewMode === 'timeline';
    const candidates = includeArchived ? [...sessions, ...archivedSessions] : sessions;
    const globalSessions = candidates.filter(isGlobalSession);
    if (globalSessions.length === 0) return null;

    const groups = buildGroupedSessions(globalSessions, '~', [], null, false)
      .map((group) => hasSessionSearchQuery
        ? { ...group, sessions: filterSessionNodesForSearch(group.sessions, normalizedSessionSearchQuery) }
        : group)
      .filter((group) => group.sessions.length > 0);
    if (groups.length === 0) return null;

    return {
      project: {
        id: '__home__',
        path: '~',
        normalizedPath: '~',
        label: 'No folder',
      },
      groups,
    };
  }, [
    archivedSessions,
    buildGroupedSessions,
    filterSessionNodesForSearch,
    hasSessionSearchQuery,
    isGlobalSession,
    normalizedSessionSearchQuery,
    sessions,
    sidebarViewMode,
  ]);

  const archivedShelfItems = useArchivedShelfItems({
    viewMode: sidebarViewMode,
    enabled: !hasSessionSearchQuery && !showOnlyMainWorkspace,
    projects: sortedProjects,
    archivedSessions,
    getArchivedSessionsForProject,
    isGlobalSession,
    buildGroupedSessions,
    availableWorktreesByProject,
    projectRepoStatus,
    projectRootBranches,
    lastRepoStatus: lastRepoStatusRef.current,
    selectedSpaceId,
    selectedWorktreePath,
    homeDirectory,
  });

  const allFoldersOnlySearchMatchCount = React.useMemo(() => {
    if (!hasSessionSearchQuery || !allFoldersOnlySection) return 0;
    const countNodes = (nodes: SessionNode[]): number => nodes.reduce(
      (total, node) => total + 1 + countNodes(node.children),
      0,
    );
    return allFoldersOnlySection.groups.reduce((total, group) => total + countNodes(group.sessions), 0);
  }, [allFoldersOnlySection, hasSessionSearchQuery]);

  const searchEmptyState = React.useMemo(() => (
    <div className="py-6 text-center text-muted-foreground">
      <p className="typography-ui-label font-semibold">{"No matching sessions"}</p>
      <p className="typography-meta mt-1">{"Try a different title, branch, folder, or path."}</p>
    </div>
  ), []);

  const { getOrderedGroups } = useGroupOrdering(groupOrderByProject);
  const {
    sessionSidebarMetaById,
    sectionsForSidebarRender,
    filteredSectionsForSidebarRender,
    totalSessionCount,
    sessionCountByProject,
    hasActiveSessionByProject,
    activeDirectoriesByProject,
    hasUnseenByProject,
  } = useSidebarProjectMetadata({
    projectSections,
    flatSectionsForRender,
    sectionsForRender,
    selectedSpaceId,
    selectedWorktreePath,
    homeDirectory,
    activeSessionIdSet,
    unreadSessionIdSet,
  });

  // The folder filter narrows every view that mixes folders to one folder,
  // shelves and search included. Workspace picks its folder in the spaces bar
  // instead, and a hidden header has no way to clear it, so both ignore it.
  const folderFilterEnabled = sidebarViewMode !== 'workspace' && !hideDirectoryControls;
  const [storedFolderFilter, setStoredFolderFilter] = React.useState(readFolderFilter);
  const folderFilterOptions = React.useMemo(() => buildFolderFilterOptions(
    sortedProjects
      .filter((project) => (
        getSessionsForProject(project.id).length > 0 || getArchivedSessionsForProject(project.id).length > 0
      ))
      .map((project) => ({
        id: project.id,
        label: getProjectLabel(project, homeDirectory),
        directory: project.normalizedPath,
      })),
    persistenceSessions.some(isGlobalSession),
  ), [getArchivedSessionsForProject, getSessionsForProject, homeDirectory, isGlobalSession, persistenceSessions, sortedProjects]);
  const folderFilter = folderFilterEnabled
    ? resolveFolderFilter(storedFolderFilter, folderFilterOptions)
    : FOLDER_FILTER_ALL;
  const handleSelectFolderFilter = React.useCallback((id: string) => {
    setStoredFolderFilter(id);
    writeFolderFilter(id);
  }, []);
  const folderFiltered = React.useMemo(() => applyFolderFilter({
    sections: sectionsForSidebarRender,
    homeSection: allFoldersOnlySection,
    archived: archivedShelfItems,
  }, folderFilter), [allFoldersOnlySection, archivedShelfItems, folderFilter, sectionsForSidebarRender]);
  const filteredSearchMatchCount = React.useMemo(() => {
    if (folderFilter === FOLDER_FILTER_ALL) {
      return searchMatchCount + allFoldersOnlySearchMatchCount;
    }
    if (folderFilter === FOLDER_FILTER_HOME) return allFoldersOnlySearchMatchCount;
    if (!hasSessionSearchQuery) return 0;
    return countSectionSearchMatches(
      sectionsForRender.filter((section) => section.project.id === folderFilter),
      groupSearchDataByGroup,
    );
  }, [
    allFoldersOnlySearchMatchCount,
    folderFilter,
    groupSearchDataByGroup,
    hasSessionSearchQuery,
    searchMatchCount,
    sectionsForRender,
  ]);
  const headerFolderFilter = React.useMemo(() => (
    folderFilterEnabled
      ? { options: folderFilterOptions, selected: folderFilter, onSelect: handleSelectFolderFilter }
      : null
  ), [folderFilter, folderFilterEnabled, folderFilterOptions, handleSelectFolderFilter]);

  const handleSelectProject = React.useCallback((id: string | null) => {
    useSidebarSpaceStore.getState().selectSpace(id);
    if (!id) return;
    setActiveProjectIdOnly(id);
    const section = projectSections.find((candidate) => candidate.project.id === id);
    const rootGroup = section?.groups.find((group) => group.isMain);
    const firstSession = rootGroup?.sessions[0]?.session;
    if (firstSession) {
      stableHandleSessionSelect(firstSession.id, rootGroup?.directory ?? section?.project.normalizedPath ?? null, { keepPanelOpen: true });
    } else if (section) {
      openNewSessionDraftFromTree({ selectedProjectId: id, directoryOverride: section.project.normalizedPath });
    }
  }, [
    openNewSessionDraftFromTree,
    projectSections,
    setActiveProjectIdOnly,
    stableHandleSessionSelect,
  ]);

  // Discover/refresh PR status for expanded projects' worktree branches so
  // session rows can tint their branch marker and show PR state in tooltips.


  const desktopHeaderActionButtonClass =
    'inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md leading-none text-foreground hover:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:cursor-not-allowed';
  const mobileHeaderActionButtonClass =
    'flex size-10 shrink-0 items-center justify-center rounded-full leading-none text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed';
  const headerActionButtonClass = mobileVariant ? mobileHeaderActionButtonClass : desktopHeaderActionButtonClass;
  const headerActionIconClass = mobileVariant ? 'size-5' : 'size-4';

  const renderSessionNode = useStableRenderCallback(
    (
      node: SessionNode,
      depth: number = 0,
      groupDirectory?: string | null,
      projectId?: string | null,
      archivedBucket: boolean = false,
      secondaryMeta?: { projectLabel?: string | null; branchLabel?: string | null; globalSession?: boolean } | null,
      renderContext: 'project' | 'recent' = 'project',
      renderExtras?: SessionNodeRenderExtras,
    ): React.ReactNode => (
      <SessionNodeItem
        node={node}
        depth={depth}
        groupDirectory={groupDirectory}
        projectId={projectId}
        archivedBucket={archivedBucket}
        pinnedSessionIds={pinnedSessionIds}
        expandedParents={projectExpandedParents}
        hasSessionSearchQuery={hasSessionSearchQuery}
        normalizedSessionSearchQuery={normalizedSessionSearchQuery}
        editingId={editingId}
        setEditingId={setEditingId}
        editTitle={editTitle}
        setEditTitle={setEditTitle}
        handleSaveEdit={stableHandleSaveEdit}
        handleCancelEdit={stableHandleCancelEdit}
        toggleParent={toggleParent}
        handleSessionSelect={stableHandleSessionSelect}
        handleSessionDoubleClick={stableHandleSessionDoubleClick}
        togglePinnedSession={togglePinnedSession}
        handleShareSession={stableHandleShareSession}
        copiedSessionId={copiedSessionId}
        handleCopyShareUrl={stableHandleCopyShareUrl}
        handleCopySessionId={stableHandleCopySessionId}
        handleUnshareSession={stableHandleUnshareSession}
        openSidebarMenuKey={openSidebarMenuKey}
        setOpenSidebarMenuKey={setOpenSidebarMenuKey}
        renamingFolderId={renamingFolderId}
        getFoldersForScope={getFoldersForScope}
        getSessionFolderId={getSessionFolderId}
        removeSessionFromFolder={removeSessionFromFolder}
        addSessionToFolder={addSessionToFolder}
        createFolderAndStartRename={stableCreateFolderAndStartRename}
        handleDeleteSession={stableHandleDeleteSession}
        handleRestoreSession={stableHandleRestoreSession}
        mobileVariant={mobileVariant}
        alwaysShowActions={alwaysShowSidebarActions}
        allowQuickArchiveAction={allowQuickArchiveAction}
        renderSessionNode={renderSessionNode}
        secondaryMeta={secondaryMeta}
        renderContext={renderContext}
        subtreeContainsEditing={renderExtras?.subtreeContainsEditing ?? EMPTY_SUBTREE_SET}
        menuOpenSessionId={renderExtras?.menuOpenSessionId ?? null}
        nodeStructureKey={renderExtras?.nodeStructureKey ?? ''}
        childRenderExtrasFor={renderExtras?.childRenderExtrasFor}
      />
    ),
  );

  // Selection scope is the project id; bulk folder actions need the project's
  // directory scopes (root + worktrees) to resolve folders across worktrees.
  const folderScopesByProject = React.useMemo(() => {
    const map = new Map<string, Array<{ scopeKey: string; directory: string | null }>>();
    flatSectionsForRender.forEach((section) => {
      const flatGroup = section.groups[0];
      if (flatGroup?.folderScopes && flatGroup.folderScopes.length > 0) {
        map.set(section.project.id, flatGroup.folderScopes);
      }
    });
    return map;
  }, [flatSectionsForRender]);

  const renderProjectStatusIndicator = React.useCallback((_projectId: string, groups: SessionGroup[]) => {
    const directories: Array<string | null> = [];
    groups.forEach((group) => {
      directories.push(group.directory);
      group.folderScopes?.forEach((scope) => directories.push(scope.directory));
    });
    return <ProjectAggregateStatusIndicator directories={directories} />;
  }, []);

  const toggleCollapsedGroup = React.useCallback((key: string) => {
    resetGroupSessionLimit(key);
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, [resetGroupSessionLimit]);

  const renderGroupSessions = React.useCallback(
    (
      group: SessionGroup,
      groupKey: string,
      projectId?: string | null,
      hideGroupLabel?: boolean,
      dragHandleProps?: SortableDragHandleProps | null,
      compactBodyPadding?: boolean,
    ) => (
      <SessionGroupSection
        group={group}
        groupKey={groupKey}
        projectId={projectId}
        hideGroupLabel={hideGroupLabel}
        dragHandleProps={dragHandleProps}
        compactBodyPadding={compactBodyPadding}
        hasSessionSearchQuery={hasSessionSearchQuery}
        normalizedSessionSearchQuery={normalizedSessionSearchQuery}
        groupSearchDataByGroup={groupSearchDataByGroup}
        visibleSessionCount={visibleSessionCountByGroup.get(groupKey)}
        collapsedGroups={collapsedGroups}
        hideDirectoryControls={hideDirectoryControls}
        collapsedFolderIds={collapsedFolderIds}
        toggleFolderCollapse={toggleFolderCollapse}
        renameFolder={renameFolder}
        deleteFolder={deleteFolder}
        showDeletionDialog={showDeletionDialog}
        setDeleteFolderConfirm={setDeleteFolderConfirm}
        renderSessionNode={renderSessionNode}
        showMoreGroupSessions={showMoreGroupSessions}
        resetGroupSessionLimit={resetGroupSessionLimit}
        mobileVariant={mobileVariant}
        alwaysShowActions={alwaysShowSidebarActions}
        activeProjectId={activeProjectId}
        setActiveProjectIdOnly={setActiveProjectIdOnly}
        setActiveMainTab={setActiveMainTab}
        setSessionSwitcherOpen={setSessionSwitcherOpen}
        openNewSessionDraft={openNewSessionDraftFromTree}
        addSessionToFolder={addSessionToFolder}
        createFolderAndStartRename={stableCreateFolderAndStartRename}
        renamingFolderId={renamingFolderId}
        renameFolderDraft={renameFolderDraft}
        setRenameFolderDraft={setRenameFolderDraft}
        setRenamingFolderId={setRenamingFolderId}
        pinnedSessionIds={pinnedSessionIds}
        expandedParents={projectExpandedParents}
        sessionOrderIndex={sessionOrderIndex}
        editingId={editingId}
        editTitle={editTitle}
        openSidebarMenuKey={openSidebarMenuKey}
        activeActivitySessionIds={activeSessionIdSet}
        unreadActivitySessionIds={unreadSessionIdSet}
        onToggleCollapsedGroup={toggleCollapsedGroup}
      />
    ),
    [
      hasSessionSearchQuery,
      normalizedSessionSearchQuery,
      groupSearchDataByGroup,
      visibleSessionCountByGroup,
      collapsedGroups,
      hideDirectoryControls,
      collapsedFolderIds,
      toggleFolderCollapse,
      renameFolder,
      deleteFolder,
      showDeletionDialog,
      renderSessionNode,
      showMoreGroupSessions,
      resetGroupSessionLimit,
      mobileVariant,
      alwaysShowSidebarActions,
      activeProjectId,
      setActiveProjectIdOnly,
      setActiveMainTab,
      setSessionSwitcherOpen,
      openNewSessionDraftFromTree,
      addSessionToFolder,
      stableCreateFolderAndStartRename,
      renamingFolderId,
      renameFolderDraft,
      pinnedSessionIds,
      projectExpandedParents,
      sessionOrderIndex,
      editingId,
      editTitle,
      openSidebarMenuKey,
      activeSessionIdSet,
      unreadSessionIdSet,
      toggleCollapsedGroup,
    ],
  );

  const isInlineEditing = Boolean(renamingFolderId || editingId || editingProjectDialogId);

  // Read at click time, so the bulk hook does not change with every list update.
  const sessionsRef = React.useRef(sessions);
  sessionsRef.current = sessions;
  const resolveSessionDirectory = React.useCallback((sessionId: string): string | null => (
    sessionsRef.current.find((session) => session.id === sessionId)?.directory ?? null
  ), []);

  const {
    selectionModeEnabled,
    hasSelection,
    selectedIdsSize,
    bulkScopeIsArchived,
    derivedSelectionScope,
    bulkScopeFolders,
    bulkCanRemoveFromFolder,
    handleToggleSelectionMode,
    handleExitSelectionMode,
    handleBulkMoveToFolder,
    handleBulkCreateFolderAndMove,
    handleBulkRemoveFromFolder,
    handleBulkDelete,
    handleBulkRestore,
    confirmBulkDelete,
  } = useSidebarBulkActions({
    isInlineEditing,
    showDeletionDialog,
    foldersMap,
    folderScopesByProject,
    addSessionsToFolder,
    removeSessionsFromFolders,
    createFolderAndStartRename,
    resolveSessionDirectory,
    unarchiveSessions,
    deleteSessions,
    setBulkDeleteConfirm,
  });

  const handleOpenNewSessionDraftFromHeader = React.useCallback(() => {
    useUIStore.getState().closeMainSurfaces();
    setActiveMainTab('chat');
    if (mobileVariant) {
      setSessionSwitcherOpen(false);
    }
    openNewSessionDraft();
    onNavigateAway?.();
  }, [mobileVariant, onNavigateAway, openNewSessionDraft, setActiveMainTab, setSessionSwitcherOpen]);

  const handleRequestCloseWorktree = React.useCallback((projectId: string, worktree: NonNullable<CloseWorktreeConfirmState>['worktree']) => {
    const project = projects.find((candidate) => candidate.id === projectId);
    if (!project) return;

    const normalizedWorktreePath = normalizePath(worktree.path)?.toLowerCase();
    const hasActiveSession = Boolean(
      normalizedWorktreePath && activeDirectoriesByProject.get(projectId)?.has(normalizedWorktreePath),
    );
    setCloseWorktreeConfirm({
      projectId,
      projectPath: project.path,
      worktree,
      hasActiveSession,
    });
  }, [activeDirectoriesByProject, projects]);

  const confirmCloseWorktree = React.useCallback(async ({ force }: { force: boolean }) => {
    const pending = closeWorktreeConfirm;
    if (!pending) return;

    const normalizedWorktreePath = normalizePath(pending.worktree.path)?.toLowerCase();
    const hasActiveSession = Boolean(
      normalizedWorktreePath && activeDirectoriesByProject.get(pending.projectId)?.has(normalizedWorktreePath),
    );
    if (hasActiveSession) {
      setCloseWorktreeConfirm({ ...pending, hasActiveSession: true });
      toast.warning('Stop the active session before closing this worktree.');
      return;
    }

    if (!git.deleteGitWorktree) {
      toast.error('Closing worktrees is not supported by this runtime.');
      return;
    }

    try {
      const result = await git.deleteGitWorktree(pending.projectPath, {
        directory: pending.worktree.path,
        force,
      });
      if (!result?.success) {
        throw new Error('Git worktree removal was not confirmed by the server.');
      }

      // Forced: this follows an explicit remove mutation, so the freshness
      // window must not serve the pre-delete topology.
      let refreshed = await refreshWorktreeProject(pending.projectPath, git, { force: true });
      const targetPath = normalizePath(pending.worktree.path);
      // refreshProject coalesces concurrent polls for the same project. If a
      // discovery fetch started before removal, the first result can predate
      // the delete; re-read once when the removed path is still listed.
      if (
        refreshed !== null
        && targetPath !== null
        && refreshed.some((entry) => normalizePath(entry.path) === targetPath)
      ) {
        refreshed = await refreshWorktreeProject(pending.projectPath, git, { force: true });
      }
      const isCurrentWorktree = targetPath !== null && normalizePath(currentDirectory) === targetPath;
      const isSelectedWorktree = targetPath !== null
        && selectedSpaceId === pending.projectId
        && normalizePath(selectedWorktreePath) === targetPath;
      if (isCurrentWorktree || isSelectedWorktree) {
        handleSelectProject(pending.projectId);
      }

      setCloseWorktreeConfirm(null);
      if (refreshed === null) {
        toast.warning('Worktree closed, but the sidebar could not be refreshed.');
      } else {
        toast.success('Worktree closed.');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Try again.';
      toast.error('Failed to close worktree.', { description: message });
    }
  }, [
    activeDirectoriesByProject,
    closeWorktreeConfirm,
    currentDirectory,
    git,
    handleSelectProject,
    refreshWorktreeProject,
    selectedSpaceId,
    selectedWorktreePath,
  ]);

  return (
    // Header/action tooltips only. Session rows do not use hover/hold tooltips.
    <TooltipProvider delay={400} closeDelay={150} timeout={600}>
    <div
      ref={sessionSearchContainerRef}
      className={cn(
        'relative flex h-full flex-col text-foreground overflow-x-hidden',
        mobileVariant ? '' : 'bg-transparent',
      )}
    >
      <ProjectSessionSelectionEffect
        projectSections={projectSections}
        activeProjectId={activeProjectId}
        initialActiveSessionByProject={initialActiveSessionByProject}
        persistActiveSessionByProject={persistActiveSessionByProject}
        handleSessionSelect={stableHandleSessionSelect}
        mobileVariant={mobileVariant}
        openNewSessionDraft={openNewSessionDraft}
        setActiveMainTab={setActiveMainTab}
        setSessionSwitcherOpen={setSessionSwitcherOpen}
      />
      {!hideDirectoryControls && !mobileVariant ? (
        <SidebarNav
          onNewSession={handleOpenNewSessionDraftFromHeader}
          showSidebarToggle
        />
      ) : null}

      <SidebarHeader
        hideDirectoryControls={hideDirectoryControls}
        handleOpenDirectoryDialog={handleOpenDirectoryDialog}
        onOpenArchive={() => {
          if (mobileVariant) setSessionSwitcherOpen(false);
          setArchivePageOpen(true);
        }}
        onOpenSettings={mobileVariant ? handleOpenSettings : undefined}
        onOpenInstances={mobileVariant ? mobileAppActions?.openInstances : undefined}
        instanceLabel={mobileVariant ? mobileAppActions?.instanceLabel : undefined}
        onOpenUpdate={mobileVariant ? mobileAppActions?.openUpdate : undefined}
        headerActionIconClass={headerActionIconClass}
        headerActionButtonClass={headerActionButtonClass}
        isSessionSearchOpen={isSessionSearchOpen}
        setIsSessionSearchOpen={setIsSessionSearchOpen}
        sessionSearchInputRef={sessionSearchInputRef}
        sessionSearchQuery={sessionSearchQuery}
        setSessionSearchQuery={setSessionSearchQuery}
        hasSessionSearchQuery={hasSessionSearchQuery}
        searchMatchCount={sidebarViewMode === 'workspace'
          ? searchMatchCount + (selectedSpaceId === null ? allFoldersOnlySearchMatchCount : 0)
          : filteredSearchMatchCount}
        selectionModeEnabled={selectionModeEnabled}
        onToggleSelectionMode={handleToggleSelectionMode}
        mobileVariant={mobileVariant}
        folderFilter={headerFolderFilter}
      />

      {piConnection === 'error' || piConnection === 'unavailable' ? (
        <div
          role="alert"
          className="mx-2 mb-2 rounded border border-[var(--status-error-border)] bg-[var(--status-error-background)] p-2 text-xs text-foreground"
        >
          {"Unable to reach server"}
        </div>
      ) : null}

      {!hideDirectoryControls && projectSections.length > 0 && sidebarViewMode === 'workspace' ? (
        <SidebarSpacesBar
          projects={projectSections.map((s) => s.project)}
          selectedProjectId={selectedSpaceId}
          selectedWorktreePath={selectedWorktreePath}
          worktreesByProject={availableWorktreesByProject}
          worktreeErrorsByProject={worktreeErrorsByProject}
          onSelectProject={handleSelectProject}
          onSelectWorktree={(projectId, worktreePath) => {
            useSidebarSpaceStore.getState().selectWorktree(projectId, worktreePath);
            setActiveProjectIdOnly(projectId);
            const section = projectSections.find((candidate) => candidate.project.id === projectId);
            const group = section?.groups.find((candidate) => normalizePath(candidate.directory) === normalizePath(worktreePath));
            const firstSession = group?.sessions[0]?.session;
            if (firstSession) {
              stableHandleSessionSelect(firstSession.id, worktreePath, { keepPanelOpen: true });
            } else {
              openNewSessionDraftFromTree({ selectedProjectId: projectId, directoryOverride: worktreePath });
            }
          }}
          onCloseWorktree={handleRequestCloseWorktree}
          onOpenDirectoryDialog={handleOpenDirectoryDialog}
          onOpenProjectEditDialog={setEditingProjectDialogId}
          onRemoveProject={removeProject}
          totalSessionCount={totalSessionCount}
          getSessionCountForProject={(id) => sessionCountByProject.get(id) ?? 0}
          hasActiveSessionByProject={hasActiveSessionByProject}
          activeDirectoriesByProject={activeDirectoriesByProject}
          hasUnseenByProject={hasUnseenByProject}
          homeDirectory={homeDirectory}
          mobileVariant={mobileVariant}
        />
      ) : null}

      <SidebarProjectsList
        viewMode={sidebarViewMode}
        timelineBoundaries={timelineBoundaries}
        onOpenDirectoryDialog={handleOpenDirectoryDialog}
        stickyFolderHeaders={stickyZoneHeaders}
        sectionsForRender={sidebarViewMode === 'workspace' ? filteredSectionsForSidebarRender : folderFiltered.sections}
        allFoldersOnlySection={sidebarViewMode === 'workspace' ? (selectedSpaceId === null ? allFoldersOnlySection : null) : folderFiltered.homeSection}
        isAllFoldersView={sidebarViewMode === 'workspace' ? selectedSpaceId === null : sidebarViewMode === 'timeline'}
        projectSections={projectSections}
        activeProjectId={activeProjectId}
        showOnlyMainWorkspace={showOnlyMainWorkspace}
        hasSessionSearchQuery={hasSessionSearchQuery}
        emptyState={emptyState}
        searchEmptyState={searchEmptyState}
        pinnedSessionIds={pinnedSessionIds}
        archivedShelfItems={sidebarViewMode === 'workspace' ? archivedShelfItems : folderFiltered.archived}
        renderSessionNode={renderSessionNode}
        renderGroupSessions={renderGroupSessions}
        homeDirectory={homeDirectory}
        collapsedProjects={collapsedProjects}
        hideDirectoryControls={hideDirectoryControls}
        projectRepoStatus={projectRepoStatus}
        mobileVariant={mobileVariant}
        alwaysShowActions={alwaysShowSidebarActions}
        toggleProject={toggleProject}
        setActiveProjectIdOnly={setActiveProjectIdOnly}
        setActiveMainTab={setActiveMainTab}
        setSessionSwitcherOpen={setSessionSwitcherOpen}
        openNewSessionDraft={openNewSessionDraftFromTree}
        openProjectEditDialog={setEditingProjectDialogId}
        removeProject={removeProject}
        reorderProjects={reorderProjects}
        getOrderedGroups={getOrderedGroups}
        setGroupOrderByProject={setGroupOrderByProject}
        renderProjectStatusIndicator={renderProjectStatusIndicator}
        openSidebarMenuKey={openSidebarMenuKey}
        setOpenSidebarMenuKey={setOpenSidebarMenuKey}
        isInlineEditing={isInlineEditing}
      />

      {/* Dedicated mobile: the new-session action is a footer under the
          session list, so the bottom-anchored shelves sit right above it
          instead of above a padded gap. Hidden while the bulk selection bar
          owns the bottom edge. The tablet sidebar keeps the SidebarNav
          control instead (mobileVariant is false there). */}
      {mobileVariant && !(selectionModeEnabled && hasSelection) ? (
        <div className="flex shrink-0 flex-col gap-2 px-4 pb-[calc(0.75rem+var(--oc-safe-area-bottom,0px))] pt-2">
          <BackgroundTasksMenu variant="mobile" />
          <Button
            type="button"
            variant="default"
            size="lg"
            className="w-full"
            onClick={handleOpenNewSessionDraftFromHeader}
          >
            <Icon name="chat-new" className="size-4" />
            {"New session"}
          </Button>
        </div>
      ) : null}

      {selectionModeEnabled && hasSelection ? (
        <BulkActionBar
          selectedCount={selectedIdsSize}
          scopeKey={derivedSelectionScope}
          scopeFolders={bulkScopeFolders}
          archivedBucket={bulkScopeIsArchived}
          onMoveToFolder={handleBulkMoveToFolder}
          onCreateFolderAndMove={handleBulkCreateFolderAndMove}
          onRemoveFromFolder={handleBulkRemoveFromFolder}
          canRemoveFromFolder={bulkCanRemoveFromFolder}
          onRestore={handleBulkRestore}
          onDelete={handleBulkDelete}
          onDone={handleExitSelectionMode}
        />
      ) : null}

      {!mobileVariant ? (
      <SidebarFooter
        onOpenSettings={handleOpenSettings}
        onOpenShortcuts={toggleHelpDialog}
        onOpenAbout={() => {
          setSettingsPage('about');
          setSettingsDialogOpen(true);
        }}
        onOpenUpdate={handleOpenUpdateDialog}
        showAllAgentResponses={showAllAgentResponses}
        onToggleShowAllAgentResponses={() => setShowAllAgentResponses(!showAllAgentResponses)}
        showRuntimeButtons
        showUpdateButton={showSidebarUpdateButton}
      />
      ) : null}

      <SidebarDialogs
        updateDialogOpen={updateDialogOpen}
        setUpdateDialogOpen={setUpdateDialogOpen}
        updateStore={updateStore}
        editingProject={editingProject}
        setEditingProjectDialogId={setEditingProjectDialogId}
        handleSaveProjectEdit={handleSaveProjectEdit}
        deleteSessionConfirm={deleteSessionConfirm}
        setDeleteSessionConfirm={setDeleteSessionConfirm}
        showDeletionDialog={showDeletionDialog}
        setShowDeletionDialog={setShowDeletionDialog}
        confirmDeleteSession={confirmDeleteSession}
        deleteFolderConfirm={deleteFolderConfirm}
        setDeleteFolderConfirm={setDeleteFolderConfirm}
        confirmDeleteFolder={confirmDeleteFolder}
        closeWorktreeConfirm={closeWorktreeConfirm}
        setCloseWorktreeConfirm={setCloseWorktreeConfirm}
        confirmCloseWorktree={confirmCloseWorktree}
        bulkDeleteConfirm={bulkDeleteConfirm}
        setBulkDeleteConfirm={setBulkDeleteConfirm}
        confirmBulkDelete={confirmBulkDelete}
      />
    </div>
    </TooltipProvider>
  );
};

export const SessionSidebar = React.memo(SessionSidebarComponent);
