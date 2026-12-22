import React from 'react';
import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import type { SidebarViewMode } from '@/lib/sidebarViewMode';
import { useSessionPinnedStore } from '@/stores/useSessionPinnedStore';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionShelves } from './hooks/useSessionShelves';
import { useTimelineBoundaries } from './hooks/useTimelineBoundaries';
import { useSidebar } from './sidebarContext';
import { SidebarFolderTree } from './SidebarFolderTree';
import { PagedRows, SidebarSectionHeading, SidebarSessionLikeButton } from './sidebarRowChrome';
import { listArchived, listSessions } from './sidebarSections';
import { BottomShelves, SessionCards, SidebarThreadsList } from './SidebarThreadsList';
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

interface SidebarSessionListProps {
  viewMode: SidebarViewMode;
  isVisible: boolean;
  /** The sessions to list, already narrowed to the chosen folder and the search. */
  sections: readonly ProjectSection[];
  /** For the Archived shelf; empty where archived sessions are listed in place. */
  archivedSections: readonly ProjectSection[];
  /** The folder or worktree Workspace shows, where a draft would start. */
  folder: { projectId: string; directory: string } | null;
  onEditFolder: (id: string) => void;
}

/** The scrolling part of the sidebar: the sessions, laid out as the view asks. */
export const SidebarSessionList: React.FC<SidebarSessionListProps> = ({ viewMode, isVisible, sections, archivedSections, folder, onEditFolder }) => {
  const { mobileVariant, query, newSession } = useSidebar();
  const pinnedIds = useSessionPinnedStore((state) => state.ids);
  const items = React.useMemo(() => listSessions(sections, pinnedIds), [pinnedIds, sections]);
  const archived = React.useMemo(() => listArchived(archivedSections), [archivedSections]);
  const isThreads = viewMode === 'threads';
  const isTree = viewMode === 'folder';
  const shelves = useSessionShelves(items, { enabled: isThreads || isTree, workingShelf: isThreads });

  let list: React.ReactNode;
  if (isTree ? sections.length === 0 && archived.length === 0 : items.length === 0 && (!isThreads || archived.length === 0)) {
    list = query ? (
      <div className="py-6 text-center text-muted-foreground">
        <p className="typography-ui-label font-semibold">No matching sessions</p>
        <p className="mt-1 typography-meta">Try a different title, branch, folder, or path.</p>
      </div>
    ) : (
      <SidebarSessionLikeButton
        icon="chat-new"
        onClick={() => newSession(folder ? { selectedProjectId: folder.projectId, directoryOverride: folder.directory } : undefined)}
      >
        New session
      </SidebarSessionLikeButton>
    );
  } else if (shelves) {
    list = isThreads
      ? <SidebarThreadsList shelves={shelves} archived={archived} />
      : <SidebarFolderTree sections={sections} shelves={shelves} archived={archived} onEditFolder={onEditFolder} />;
  } else if (viewMode === 'timeline') {
    list = <PagedRows items={items} first={30} step={30}>{(visible) => <Timeline items={visible} isVisible={isVisible} />}</PagedRows>;
  } else if (folder) {
    // A folder keeps the order of its last prompts, and its name would repeat on every row.
    const { project, sessions } = sections[0];
    list = (
      <PagedRows key={folder.directory} items={sessions} first={5} step={7} all={query !== ''}>
        {(visible) => <SessionCards items={visible.map((node) => ({ node, project, isPinned: false, timestamp: 0 }))} showFolder={false} />}
      </PagedRows>
    );
  } else {
    list = <PagedRows items={items} first={30} step={30}>{(visible) => <SessionCards items={visible} />}</PagedRows>;
  }

  return (
    // Without [overflow-anchor:none] the browser holds "Show more" in place and
    // the new rows seem to come in above it.
    <ScrollableOverlay
      useScrollShadow
      hideTopScrollShadow
      scrollShadowSize={mobileVariant ? 12 : 20}
      outerClassName="flex-1 min-h-0"
      className="oc-sidebar-scroller pb-1 pt-2 [overflow-anchor:none]"
    >
      <div className="flex min-h-full flex-col gap-1 px-2">
        {viewMode === 'workspace' ? (
          <>
            <div>{list}</div>
            <BottomShelves archived={archived} showFolder={!folder} />
          </>
        ) : shelves ? list : <div>{list}</div>}
      </div>
    </ScrollableOverlay>
  );
};
