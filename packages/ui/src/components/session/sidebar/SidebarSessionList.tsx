import React from 'react';
import { Button } from '@/components/ui/button';
import { normalizePath } from '@/lib/pathNormalization';
import { sessionEvents } from '@/lib/sessionEvents';
import type { SidebarViewMode } from '@/lib/sidebarViewMode';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useSessionPinnedStore } from '@/stores/useSessionPinnedStore';
import { useUIStore } from '@/stores/useUIStore';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { listKnownSessionDirectories } from '@/sync/known-session-directories';
import { useSessionShelves } from './hooks/useSessionShelves';
import { useTimelineBoundaries } from './hooks/useTimelineBoundaries';
import { ListMotion } from './ListMotion';
import { useSidebar } from './sidebarContext';
import { SidebarEmptyState, SidebarOutline, SidebarWelcome } from './SidebarEmptyState';
import { SidebarFolderTree } from './SidebarFolderTree';
import { SessionCards, SidebarListLayout } from './SidebarListLayout';
import { PagedRows, SidebarSectionHeading, SidebarSessionLikeButton } from './sidebarRowChrome';
import { listArchived, listSessions } from './sidebarSections';
import {
  SIDEBAR_LIST_FIRST_PAGE,
  SIDEBAR_LIST_PAGE_STEP,
  WORKSPACE_FOLDER_FIRST_PAGE,
  WORKSPACE_FOLDER_PAGE_STEP,
  workspaceFolderPageSlot,
} from './sidebarStorage';
import { SidebarThreadsList } from './SidebarThreadsList';
import { getTimelineBoundaries, groupTimelineItems, resolveTimelineWeekStart, TIMELINE_BUCKET_LABELS } from './timelineBuckets';
import type { ProjectSection, SessionListItem } from './types';

const Timeline: React.FC<{ items: readonly SessionListItem[]; isVisible: boolean }> = ({ items, isVisible }) => {
  const weekStart = resolveTimelineWeekStart(useUIStore((state) => state.weekStartPreference));
  // A hidden sidebar has no clock running; its rows only need some grouping.
  const boundaries = useTimelineBoundaries(isVisible, weekStart) ?? getTimelineBoundaries(Date.now(), weekStart);
  const groups = groupTimelineItems(items, { getTimestamp: (item) => item.timestamp, isPinned: (item) => item.isPinned, boundaries });
  return groups.map((group, index) => (
    <section key={group.id} aria-label={TIMELINE_BUCKET_LABELS[group.id]} data-timeline-bucket={group.id}>
      <SidebarSectionHeading label={TIMELINE_BUCKET_LABELS[group.id]} first={index === 0} />
      <SessionCards items={group.items} />
    </section>
  ));
};

/**
 * A list is only sure to be empty once every folder it covers was listed. A
 * closed folder stays in the catalog unlisted, so only the known ones count.
 */
const useListing = (directories: readonly string[] | null): 'ready' | 'loading' | 'failed' => {
  const connection = usePiSessionSnapshot((state) => state.connection, undefined, 'chrome');
  const statusByDirectory = usePiSessionSnapshot((state) => state.catalog.listStatusByDirectory, undefined, 'catalog');
  const covered = directories && new Set(directories.map((directory) => normalizePath(directory)?.toLowerCase()));
  const statuses = listKnownSessionDirectories()
    .filter((directory) => !covered || covered.has(directory.toLowerCase()))
    .map((directory) => statusByDirectory.get(directory));
  if (statuses.includes('failed')) return 'failed';
  return connection === 'ready' && statuses.length > 0 && statuses.every((status) => status === 'ready') ? 'ready' : 'loading';
};

interface SidebarSessionListProps {
  viewMode: SidebarViewMode;
  isVisible: boolean;
  /** Names the folder and search the sessions are narrowed to. */
  scope: string;
  /** The directories it is narrowed to, or `null` for every one. */
  directories: readonly string[] | null;
  /** The sessions to list, already narrowed to the chosen folder and the search. */
  sections: readonly ProjectSection[];
  /** For the Archived shelf; empty where archived sessions are listed in place. */
  archivedSections: readonly ProjectSection[];
  /** The folder or worktree Workspace shows, where a draft would start. */
  folder: { projectId: string; directory: string } | null;
  onEditFolder: (id: string) => void;
}

/** The sidebar's sessions, laid out as the view asks. */
export const SidebarSessionList: React.FC<SidebarSessionListProps> = ({ viewMode, isVisible, scope, directories, sections, archivedSections, folder, onEditFolder }) => {
  const { query, newSession, isOneFolder, mobileVariant } = useSidebar();
  const listing = useListing(directories);
  const hasFolders = useProjectsStore((state) => state.projects.length > 0);
  const pinnedIds = useSessionPinnedStore((state) => state.ids);
  const items = React.useMemo(() => listSessions(sections, pinnedIds), [pinnedIds, sections]);
  const archived = React.useMemo(() => listArchived(archivedSections), [archivedSections]);
  const isThreads = viewMode === 'threads';
  const isTree = viewMode === 'folder';
  const shelves = useSessionShelves(items, { enabled: isThreads || isTree, workingShelf: isThreads });

  const putAway = [shelves?.snoozed.length && 'Snoozed', archived.length > 0 && 'Archived'].filter(Boolean).join(' and ');
  const whenEmpty = listing === 'loading' ? null : listing === 'failed' ? (
    <SidebarSessionLikeButton
      icon="chat-new"
      onClick={() => newSession(folder ? { selectedProjectId: folder.projectId, directoryOverride: folder.directory } : undefined)}
    >
      New session
    </SidebarSessionLikeButton>
  ) : putAway ? <SidebarEmptyState title="No recent sessions" text={`Your earlier ones are in ${putAway}, below.`} /> : <SidebarOutline />;

  let list: React.ReactNode;
  let foot: React.ReactNode = null;
  // Threads and By folder bring the layout with them, inside what their rows need.
  let hasLayout = false;
  if (isTree ? sections.length === 0 && archived.length === 0 : items.length === 0 && (!isThreads || archived.length === 0)) {
    list = query ? (
      <div className="py-6 text-center text-muted-foreground">
        <p className="typography-ui-label font-semibold">No matching sessions</p>
        <p className="mt-1 typography-meta">Try a different title, branch, folder, or path.</p>
      </div>
    ) : whenEmpty;
    if (!query && archived.length === 0 && listing === 'ready') {
      foot = hasFolders || isOneFolder ? (
        <SidebarWelcome title="No sessions yet" text="Send a message to start one. It will be listed above." />
      ) : (
        <SidebarWelcome title="Add your first folder" text="Open a project to work on. Its sessions will be listed above.">
          <Button variant="outline" size={mobileVariant ? 'lg' : 'default'} className="w-full" onClick={() => sessionEvents.requestDirectoryDialog()}>Add folder</Button>
        </SidebarWelcome>
      );
    }
  } else if (shelves) {
    hasLayout = true;
    list = isThreads
      ? <SidebarThreadsList shelves={shelves} archived={archived} whenEmpty={whenEmpty} />
      : <SidebarFolderTree sections={sections} shelves={shelves} archived={archived} onEditFolder={onEditFolder} />;
  } else if (viewMode === 'timeline') {
    list = (
      <PagedRows items={items} first={SIDEBAR_LIST_FIRST_PAGE} step={SIDEBAR_LIST_PAGE_STEP} pageSlot="timeline">
        {(visible) => <Timeline items={visible} isVisible={isVisible} />}
      </PagedRows>
    );
  } else if (folder) {
    // A folder keeps the order of its last prompts, and its name would repeat on every row.
    const { project, sessions } = sections[0];
    list = (
      <PagedRows
        key={folder.directory}
        items={sessions}
        first={WORKSPACE_FOLDER_FIRST_PAGE}
        step={WORKSPACE_FOLDER_PAGE_STEP}
        all={query !== ''}
        pageSlot={workspaceFolderPageSlot(folder.directory)}
      >
        {(visible) => <SessionCards items={visible.map((node) => ({ node, project, isPinned: false, timestamp: 0 }))} showFolder={false} />}
      </PagedRows>
    );
  } else {
    list = (
      <PagedRows items={items} first={SIDEBAR_LIST_FIRST_PAGE} step={SIDEBAR_LIST_PAGE_STEP} pageSlot="workspace-all">
        {(visible) => <SessionCards items={visible} />}
      </PagedRows>
    );
  }

  const order = React.useMemo(() => [
    items.map(({ node, isPinned }) => `${node.session.id}:${shelves?.sectionById.get(node.session.id) ?? isPinned}`),
    archived.map(({ node }) => node.session.id),
    // A folder keeps its own order. The order of the folders is left out: dragging moves those.
    sections.map(({ project, sessions }) => `${project.id}:${sessions.map((node) => node.session.id).join()}`).sort(),
  ].join('|'), [archived, items, sections, shelves]);

  return (
    <ListMotion order={order} scope={`${viewMode}|${isVisible}|${scope}`} className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      {hasLayout ? list : (
        <SidebarListLayout archived={viewMode === 'workspace' ? archived : undefined} showFolder={!folder}>{list}</SidebarListLayout>
      )}
      {foot}
    </ListMotion>
  );
};
