import { getPiSessionStore } from '@/apps/pi-session-store';
import { hasBlockingChatOverlay } from '@/components/chat/chatContainerNavigation';
import { partitionSessionShelves } from '@/components/session/sidebar/sessionShelves';
import {
  folderFilterOptions,
  readFolderFilter,
  resolveFolderFilter,
} from '@/components/session/sidebar/sidebarFolderFilter';
import {
  buildSections,
  createSessionOwner,
  listArchived,
  listSessions,
  scopeSections,
  searchSections,
} from '@/components/session/sidebar/sidebarSections';
import {
  ARCHIVED_FIRST_PAGE,
  getActiveCollapsedFolders,
  getMountedFolderFilter,
  getSidebarPageLimit,
  getSidebarShelfLimit,
  isSidebarShelfExpanded,
  SIDEBAR_LIST_FIRST_PAGE,
  WORKSPACE_FOLDER_FIRST_PAGE,
  workspaceFolderPageSlot,
} from '@/components/session/sidebar/sidebarStorage';
import {
  getTimelineBoundaries,
  groupTimelineItems,
  resolveTimelineWeekStart,
} from '@/components/session/sidebar/timelineBuckets';
import { HOME_PROJECT_ID, type SidebarProject } from '@/components/session/sidebar/types';
import { hasOpenDropdown } from '@/hooks/keyboard-shortcut-dom';
import { resolveGlobalSessionDirectory } from '@/lib/chat/sessionDirectory';
import type { Session } from '@/lib/chat/types';
import { isIMECompositionEvent } from '@/lib/ime';
import { normalizePath } from '@/lib/pathNormalization';
import { getProjectDisplayLabel } from '@/lib/projectDisplayLabel';
import {
  DEFAULT_SIDEBAR_VIEW_MODE,
  isSidebarViewMode,
  oneFolderViewMode,
} from '@/lib/sidebarViewMode';
import { isTerminalEventTarget } from '@/lib/terminalFocus';
import { isMacOS } from '@/lib/utils';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useSessionPinnedStore } from '@/stores/useSessionPinnedStore';
import { useSessionShelfStore } from '@/stores/useSessionShelfStore';
import { useSidebarSpaceStore } from '@/stores/useSidebarSpaceStore';
import { useUIStore } from '@/stores/useUIStore';
import { buildAvailableWorktreesByProject, useWorktreeStore } from '@/stores/useWorktreeStore';
import { listUiSessionsFromCatalog } from '@/sync/pi-session-catalog';
import { createSessionLifecycleComparator, useSessionOrderingStore } from '@/sync/session-ordering';
import { useSessionUIStore } from '@/sync/session-ui-store';

const DROPDOWN_SELECTOR = [
  '[data-slot="dropdown-menu-content"]',
  '[data-slot="select-content"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="menu"]',
  '[role="menuitem"]',
  '[role="option"]',
].join(',');

let activeSidebarSearchQuery = '';

/**
 * Publishes the sidebar's active search query so keyboard stepping follows
 * narrowed search results without adding React subscriptions to the shortcut path.
 */
export function setActiveSidebarSearchQuery(query: string): void {
  activeSidebarSearchQuery = query.trim().toLowerCase();
}

const readShelfLiveState = (): { working: Set<string>; needsInput: Set<string> } => {
  const working = new Set<string>();
  const needsInput = new Set<string>();
  const catalog = getPiSessionStore().getState().catalog;
  for (const record of catalog.byId.values()) {
    if (record.lifecycle === 'busy' || record.lifecycle === 'retry') working.add(record.id);
    if (record.pendingInput != null) needsInput.add(record.id);
  }
  return { working, needsInput };
};

const dedupeSessions = (sessions: readonly Session[]): Session[] => {
  const seen = new Set<string>();
  const unique: Session[] = [];
  for (const session of sessions) {
    if (seen.has(session.id)) continue;
    seen.add(session.id);
    unique.push(session);
  }
  return unique;
};

interface VisibleSidebarSessionOptions {
  /** Single-folder scope (used by VS Code's workspace sidebar). */
  projectId?: string;
  /** Override wall-clock time for deterministic tests. */
  now?: number;
}

/**
 * Computes the sessions currently visible in the sidebar in top-to-bottom display
 * order, matching `SessionSidebar` + `SidebarSessionList` while always using live
 * `rankById` (even when the sidebar panel is closed) and skipping collapsed
 * shelves and collapsed folders.
 */
export function listVisibleSidebarSessions(options: VisibleSidebarSessionOptions = {}): Session[] {
  const { projectId, now = Date.now() } = options;
  const ui = useUIStore.getState();
  const storedViewMode = ui.sidebarViewMode;
  const chosenViewMode = isSidebarViewMode(storedViewMode) ? storedViewMode : DEFAULT_SIDEBAR_VIEW_MODE;
  const isOneFolder = projectId !== undefined;
  const viewMode = isOneFolder ? oneFolderViewMode(chosenViewMode) : chosenViewMode;
  const isWorkspace = viewMode === 'workspace';
  const query = activeSidebarSearchQuery;
  const searching = query !== '';
  const withArchived = searching || viewMode === 'timeline';

  const storedProjects = useProjectsStore.getState().projects;
  const homeDirectory = useDirectoryStore.getState().homeDirectory;
  const worktreesByProject = buildAvailableWorktreesByProject(storedProjects, useWorktreeStore.getState());
  const pinnedIds = useSessionPinnedStore.getState().ids;
  const ranks = useSessionOrderingStore.getState().rankById;
  const catalog = getPiSessionStore().getState().catalog;
  const openSessions = listUiSessionsFromCatalog(catalog, { archived: false });
  const archivedSessions = listUiSessionsFromCatalog(catalog, { archived: true });
  const everySession = withArchived ? [...openSessions, ...archivedSessions] : openSessions;

  const projects: SidebarProject[] = storedProjects.flatMap((project) => {
    const normalizedPath = normalizePath(project.path);
    if (!normalizedPath) return [];
    return [{
      id: project.id,
      normalizedPath,
      label: getProjectDisplayLabel({ label: project.label, path: normalizedPath }, homeDirectory),
    }];
  });

  const context = {
    worktreesByProject,
    ownerOf: createSessionOwner(projects, worktreesByProject, homeDirectory),
    compare: createSessionLifecycleComparator(pinnedIds, ranks),
  };
  const sections = buildSections(everySession, projects, context);
  const archivedSections = withArchived ? [] : buildSections(archivedSessions, projects, context);

  const { selectedSpaceId, selectedWorktreePath } = useSidebarSpaceStore.getState();
  const space = isWorkspace ? projects.find((project) => project.id === selectedSpaceId) : undefined;
  const validWorktreePath = space && selectedWorktreePath
    && worktreesByProject.get(space.normalizedPath)?.some((worktree) => normalizePath(worktree.path) === normalizePath(selectedWorktreePath))
    ? selectedWorktreePath
    : null;
  const filterOptions = folderFilterOptions(sections, archivedSections);
  const selectedFilter = resolveFolderFilter(getMountedFolderFilter() ?? readFolderFilter(), filterOptions);
  const shownFolderIds = projectId ?? (
    isWorkspace
      ? (space?.id ?? null)
      : selectedFilter.length === 0 ? null : selectedFilter.map((option) => option.id)
  );
  const shownWorktree = isWorkspace ? (space ? validWorktreePath : undefined) : undefined;

  const shown = scopeSections(searching ? searchSections(sections, query) : sections, shownFolderIds, shownWorktree);
  const shownArchived = scopeSections(archivedSections, shownFolderIds, shownWorktree);
  const items = listSessions(shown, pinnedIds);
  const archived = listArchived(shownArchived);
  const currentSessionId = useSessionUIStore.getState().currentSessionId;
  const showSnoozed = searching || isSidebarShelfExpanded('snoozed');
  const showArchived = !withArchived && isSidebarShelfExpanded('archived');
  const archivedLimit = getSidebarShelfLimit('archived', ARCHIVED_FIRST_PAGE);
  const visibleArchived = !searching && archived.length > archivedLimit
    ? archived.filter((item, index) => index < archivedLimit || item.node.session.id === currentSessionId)
    : archived;

  if (viewMode === 'threads') {
    const { working, needsInput } = readShelfLiveState();
    const shelves = partitionSessionShelves(items, {
      entries: useSessionShelfStore.getState().entries,
      working,
      needsInput,
      now,
      workingShelf: true,
    });
    return dedupeSessions([
      ...shelves.pinned.map(({ node }) => node.session),
      ...shelves.working.map(({ node }) => node.session),
      ...shelves.active.map(({ node }) => node.session),
      ...(showSnoozed ? shelves.snoozed.map(({ node }) => node.session) : []),
      ...(showArchived ? visibleArchived.map(({ node }) => node.session) : []),
    ]);
  }

  if (viewMode === 'folder') {
    const folders = shown.filter((section) => section.project.id !== HOME_PROJECT_ID);
    const home = shown.find((section) => section.project.id === HOME_PROJECT_ID);
    const orderedSections = home ? [...folders, home] : folders;

    if (searching) {
      return dedupeSessions(orderedSections.flatMap((section) => section.sessions.map((node) => node.session)));
    }

    const { working, needsInput } = readShelfLiveState();
    const shelves = partitionSessionShelves(items, {
      entries: useSessionShelfStore.getState().entries,
      working,
      needsInput,
      now,
      workingShelf: false,
    });
    const collapsedFolders = getActiveCollapsedFolders();
    const isShelved = (sessionId: string) => {
      const section = shelves.sectionById.get(sessionId);
      return section === 'pinned' || section === 'snoozed';
    };

    const folderSessions = orderedSections.flatMap((section) => (
      collapsedFolders.has(section.project.id)
        ? []
        : section.sessions
          .filter((node) => !isShelved(node.session.id))
          .map((node) => node.session)
    ));

    return dedupeSessions([
      ...shelves.pinned.map(({ node }) => node.session),
      ...folderSessions,
      ...(isSidebarShelfExpanded('snoozed') ? shelves.snoozed.map(({ node }) => node.session) : []),
      ...(showArchived ? visibleArchived.map(({ node }) => node.session) : []),
    ]);
  }

  if (viewMode === 'timeline') {
    const weekStart = resolveTimelineWeekStart(ui.weekStartPreference);
    const boundaries = getTimelineBoundaries(now, weekStart);
    const visibleItems = items.slice(0, getSidebarPageLimit('timeline', SIDEBAR_LIST_FIRST_PAGE));
    const groups = groupTimelineItems(visibleItems, {
      getTimestamp: (item) => item.timestamp,
      isPinned: (item) => item.isPinned,
      boundaries,
    });
    return dedupeSessions(groups.flatMap((group) => group.items.map(({ node }) => node.session)));
  }

  // Workspace mode: either a picked folder/worktree (lifecycle order) or All sessions (listSessions order).
  let primary: Session[];
  if (space) {
    const folderSessions = shown[0]?.sessions.map((node) => node.session) ?? [];
    const folderDirectory = validWorktreePath ?? space.normalizedPath;
    const limit = searching
      ? folderSessions.length
      : getSidebarPageLimit(workspaceFolderPageSlot(folderDirectory), WORKSPACE_FOLDER_FIRST_PAGE);
    primary = folderSessions.slice(0, limit);
  } else {
    const limit = getSidebarPageLimit('workspace-all', SIDEBAR_LIST_FIRST_PAGE);
    primary = items.slice(0, limit).map(({ node }) => node.session);
  }
  return dedupeSessions([
    ...primary,
    ...(showArchived ? visibleArchived.map(({ node }) => node.session) : []),
  ]);
}

const scrollSidebarRowIntoView = (sessionId: string): void => {
  if (typeof document === 'undefined' || !useUIStore.getState().isSidebarOpen) return;
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(sessionId)
    : sessionId.replaceAll('"', '\\"');
  const row = document.querySelector<HTMLElement>(`[data-session-row="${escaped}"]`);
  row?.scrollIntoView?.({ block: 'nearest' });
};

/**
 * Steps to the previous (-1) or next (1) visible session in the sidebar,
 * wrapping around the currently visible list.
 */
export function cycleSidebarSession(
  direction: 1 | -1,
  options: VisibleSidebarSessionOptions = {},
): boolean {
  const sessions = listVisibleSidebarSessions(options);
  if (sessions.length === 0) return false;

  const sessionUI = useSessionUIStore.getState();
  const currentIndex = sessions.findIndex((session) => session.id === sessionUI.currentSessionId);
  if (sessions.length === 1 && currentIndex === 0) return false;

  const nextIndex = currentIndex < 0
    ? (direction === 1 ? 0 : sessions.length - 1)
    : (currentIndex + direction + sessions.length) % sessions.length;
  const next = sessions[nextIndex];
  if (!next) return false;

  useUIStore.getState().closeMainSurfaces();
  sessionUI.setCurrentSession(next.id, resolveGlobalSessionDirectory(next));
  scrollSidebarRowIntoView(next.id);
  return true;
}

const exceedsSingleLineHeight = (element: HTMLElement): boolean => {
  if (typeof getComputedStyle !== 'function') return false;
  const style = getComputedStyle(element);
  const lineHeight = parseFloat(style.lineHeight || '');
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) return false;
  const paddingY = (parseFloat(style.paddingTop || '') || 0) + (parseFloat(style.paddingBottom || '') || 0);
  const rawHeight = element instanceof HTMLTextAreaElement
    ? element.scrollHeight
    : element.getBoundingClientRect().height;
  return rawHeight - paddingY > lineHeight * 1.5;
};

const isMultiLineEditableElement = (target: EventTarget | null): boolean => {
  const element = target instanceof Element
    ? target
    : (typeof document !== 'undefined' && document.activeElement instanceof Element ? document.activeElement : null);
  if (!element) return false;

  const chatInput = element.closest<HTMLElement>('[data-chat-input="true"]');
  if (chatInput) {
    if (chatInput.querySelectorAll('.cm-line').length > 1) return true;
    const content = chatInput.querySelector<HTMLElement>('.cm-content') ?? chatInput;
    if ((content.textContent ?? '').includes('\n')) return true;
    return exceedsSingleLineHeight(content);
  }

  const textarea = element.closest<HTMLTextAreaElement>('textarea');
  if (textarea) {
    if (textarea.value.includes('\n')) return true;
    return exceedsSingleLineHeight(textarea);
  }

  const editable = element.closest<HTMLElement>('[contenteditable="true"], [contenteditable=""]');
  if (editable) {
    const text = editable.innerText ?? editable.textContent ?? '';
    if (text.includes('\n')) return true;
    return exceedsSingleLineHeight(editable);
  }

  return false;
};

const isMacOptionArrow = (event: KeyboardEvent): boolean => (
  isMacOS()
  && event.altKey
  && !event.ctrlKey
  && !event.metaKey
  && !event.shiftKey
  && (event.key === 'ArrowUp' || event.key === 'ArrowDown')
);

/**
 * True when sidebar session stepping should leave the key event to the active
 * control instead of switching sessions:
 * - Already handled by a focused control (`defaultPrevented`)
 * - Active IME composition (`isComposing` / `keyCode === 229`)
 * - Embedded terminal, modal dialogs, overlays, open dropdowns, or native `<select>`
 * - Editable non-composer CodeMirror file editors (where `Alt+Up/Down` moves lines)
 * - macOS `Option+Up/Down` while editing a multi-line message (native paragraph motion)
 */
export function shouldYieldSessionStepKey(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || isIMECompositionEvent(event) || isTerminalEventTarget(event.target)) return true;
  if (hasBlockingChatOverlay() || hasOpenDropdown()) return true;

  const target = event.target instanceof Element ? event.target : null;
  if (target) {
    if (target.closest('[role="dialog"]') !== null) return true;
    if (target.closest(DROPDOWN_SELECTOR) !== null) return true;
    if (target.closest('select') !== null) return true;
    if (
      target.closest('.cm-editor') !== null
      && target.closest('[data-chat-input="true"]') === null
      && target.closest('.cm-content[contenteditable="true"]') !== null
    ) {
      return true;
    }
  }

  if (isMacOptionArrow(event) && isMultiLineEditableElement(event.target)) {
    return true;
  }

  return false;
}
