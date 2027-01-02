import React from 'react';
import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import { cn } from '@/lib/utils';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { ListMotionContext } from './listMotionContext';
import { SessionRow } from './SessionRow';
import { useSidebar } from './sidebarContext';
import { SidebarSectionHeading, SidebarSessionLikeButton } from './sidebarRowChrome';
import {
  ARCHIVED_FIRST_PAGE,
  ARCHIVED_PAGE_STEP,
  clearMountedShelfState,
  EXPANDED_SHELVES_STORAGE_KEY,
  readStoredSet,
  setMountedShelfState,
  writeStored,
} from './sidebarStorage';
import type { SessionListItem } from './types';

// Archived can hold hundreds of sessions, so it opens on a short page.
const ARCHIVED_PAGE = ARCHIVED_PAGE_STEP;

export const SessionCards: React.FC<{ items: readonly SessionListItem[]; showFolder?: boolean }> = ({ items, showFolder = true }) => {
  const { isOneFolder } = useSidebar();
  return items.map(({ node, project }) => <SessionRow key={node.session.id} node={node} project={project} showFolder={showFolder && !isOneFolder} />);
};

/** A section under the list that starts folded; which ones are open is kept per device. */
const Shelf: React.FC<{ id: string; label: string; items: readonly SessionListItem[]; paged?: boolean; showFolder?: boolean }> = ({
  id, label, items, paged = false, showFolder,
}) => {
  const { mobileVariant, query } = useSidebar();
  const searching = query !== '';
  const currentId = useSessionUIStore((state) => state.currentSessionId);
  const [opened, setOpened] = React.useState(() => readStoredSet(EXPANDED_SHELVES_STORAGE_KEY).has(id));
  const [limit, setLimit] = React.useState(ARCHIVED_FIRST_PAGE);
  const move = React.useContext(ListMotionContext);
  const tokenRef = React.useRef<symbol | null>(null);
  if (tokenRef.current === null) tokenRef.current = Symbol(`sidebar-shelf:${id}`);
  React.useEffect(() => {
    const token = tokenRef.current!;
    setMountedShelfState(id, token, { opened, limit: paged ? limit : Number.POSITIVE_INFINITY });
    return () => clearMountedShelfState(id, token);
  }, [id, limit, opened, paged]);
  if (items.length === 0) return null;

  const expanded = searching || opened;
  const toggle = () => {
    const shelves = readStoredSet(EXPANDED_SHELVES_STORAGE_KEY);
    if (opened) shelves.delete(id);
    else shelves.add(id);
    writeStored(EXPANDED_SHELVES_STORAGE_KEY, [...shelves]);
    move(() => {
      setOpened(!opened);
      setLimit(ARCHIVED_FIRST_PAGE);
    });
  };
  const remaining = paged && !searching ? Math.max(0, items.length - limit) : 0;
  // The open session stays listed even past the page.
  const visible = remaining > 0 ? items.filter((item, index) => index < limit || item.node.session.id === currentId) : items;
  return (
    // Two open shelves share the room; each keeps its heading and a row.
    <section aria-label={label} data-session-shelf={id} className={cn('flex flex-col', !expanded ? 'shrink-0' : mobileVariant ? 'min-h-[6.125rem]' : 'min-h-[5.625rem]')}>
      <div className="shrink-0 px-2">
        <SidebarSectionHeading label={label} first count={items.length} expanded={expanded} onToggle={toggle} />
      </div>
      {expanded ? (
        <ScrollableOverlay useScrollShadow scrollShadowSize={12} className="px-2 [overflow-anchor:none]">
          <SessionCards items={visible} showFolder={showFolder} />
          {remaining > 0 ? (
            <SidebarSessionLikeButton icon="arrow-down-s" onClick={() => move(() => setLimit(limit + ARCHIVED_PAGE))}>
              {`Show ${Math.min(ARCHIVED_PAGE, remaining)} more`}
            </SidebarSessionLikeButton>
          ) : null}
        </ScrollableOverlay>
      ) : null}
    </section>
  );
};

const NO_ITEMS: readonly SessionListItem[] = [];

/**
 * A list that scrolls, with Snoozed and Archived under it. The shelves are
 * outside the scroller, so their headings are in reach however long the list
 * is; open ones take up to half the height and scroll on their own.
 */
export const SidebarListLayout: React.FC<{
  snoozed?: readonly SessionListItem[];
  archived?: readonly SessionListItem[];
  showFolder?: boolean;
  children: React.ReactNode;
}> = ({ snoozed = NO_ITEMS, archived = NO_ITEMS, showFolder, children }) => {
  const { mobileVariant } = useSidebar();
  return (
    <>
      {/* Without [overflow-anchor:none] the browser holds "Show more" in place and
          the new rows seem to come in above it. */}
      <ScrollableOverlay
        useScrollShadow
        hideTopScrollShadow
        scrollShadowSize={mobileVariant ? 12 : 20}
        outerClassName="flex-1 min-h-0"
        className="oc-sidebar-scroller pb-1 pt-2 [overflow-anchor:none]"
      >
        <div className="px-2">{children}</div>
      </ScrollableOverlay>
      {snoozed.length + archived.length > 0 ? (
        // Above the pictures of rows that fade out (rowMotion).
        <div className="relative z-10 flex max-h-1/2 shrink-0 flex-col bg-sidebar pb-1">
          <Shelf id="snoozed" label="Snoozed" items={snoozed} showFolder={showFolder} />
          <Shelf id="archived" label="Archived" items={archived} showFolder={showFolder} paged />
        </div>
      ) : null}
    </>
  );
};
