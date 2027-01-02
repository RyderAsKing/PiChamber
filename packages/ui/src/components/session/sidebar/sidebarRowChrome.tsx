import React from 'react';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { cn } from '@/lib/utils';

import { ListMotionContext } from './listMotionContext';
import { useSidebar } from './sidebarContext';
import { clearMountedPageLimit, setMountedPageLimit } from './sidebarStorage';
import { sidebarRowIconClassName, sidebarRowLabelClassName, sidebarSessionRowClassName } from './utils';
import { SessionRowVariantContext, treeRowGapClassName, treeRowSpacingClassName } from './sessionRowVariant';

/** Points right when closed and turns down when open. */
export const DisclosureChevron: React.FC<{ open: boolean; className?: string }> = ({ open, className }) => (
  <Icon
    name="arrow-right-s"
    // The transform property: the `rotate` one restyles on every frame.
    className={cn('size-4 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none', open && '[transform:rotate(90deg)]', className)}
  />
);

/** An action that sits in a list as if it were a session. */
export const SidebarSessionLikeButton: React.FC<{ icon: IconName; children: React.ReactNode; onClick: () => void }> = ({ icon, children, onClick }) => {
  const isTree = React.useContext(SessionRowVariantContext) === 'tree';
  return (
    <button
      type="button"
      onClick={onClick}
      data-motion-key={`action:${icon}:${String(children)}`}
      data-sidebar-tree-row={isTree ? '' : undefined}
      className={cn(sidebarSessionRowClassName, isTree && treeRowGapClassName, isTree && treeRowSpacingClassName)}
    >
      <Icon name={icon} className={cn(sidebarRowIconClassName, 'text-muted-foreground')} />
      <span className={cn(sidebarRowLabelClassName, 'flex-1 text-muted-foreground')}>{children}</span>
    </button>
  );
};

/** Shows a long list a page at a time. A search starts on its own first page. */
export const PagedRows = <T,>({ items, first, step, all = false, pageSlot, children }: {
  items: readonly T[];
  first: number;
  step: number;
  /** Shows everything, without buttons. */
  all?: boolean;
  /** Publishes this list's active visible limit for keyboard stepping. */
  pageSlot?: string;
  children: (visible: readonly T[]) => React.ReactNode;
}): React.ReactNode => {
  const searching = useSidebar().query !== '';
  const move = React.useContext(ListMotionContext);
  const [page, setPage] = React.useState({ limit: first, searching });
  const limit = all ? items.length : page.searching === searching ? page.limit : first;
  const effectiveLimit = all ? Number.POSITIVE_INFINITY : limit;
  const tokenRef = React.useRef<symbol | null>(null);
  if (tokenRef.current === null) tokenRef.current = Symbol('sidebar-paged-rows');
  React.useEffect(() => {
    if (!pageSlot) return;
    const token = tokenRef.current!;
    setMountedPageLimit(pageSlot, token, effectiveLimit);
    return () => clearMountedPageLimit(pageSlot, token);
  }, [effectiveLimit, pageSlot]);
  const remaining = items.length - Math.min(limit, items.length);
  return (
    <>
      {children(remaining > 0 ? items.slice(0, limit) : items)}
      {remaining > 0 ? (
        <SidebarSessionLikeButton icon="arrow-down-s" onClick={() => move(() => setPage({ limit: limit + step, searching }))}>
          {`Show ${remaining} more ${remaining === 1 ? 'session' : 'sessions'}`}
        </SidebarSessionLikeButton>
      ) : !all && items.length > first ? (
        <SidebarSessionLikeButton icon="arrow-up-s" onClick={() => move(() => setPage({ limit: first, searching }))}>
          Show fewer sessions
        </SidebarSessionLikeButton>
      ) : null}
    </>
  );
};

// Every section label shares one role: label size, semibold, muted. The
// weight sets it apart from row metadata at the same tone, and a plain heading
// (Recent, Today) and a shelf toggle (Snoozed) read as peers.
const sectionHeadingClassName = 'select-none px-3 pb-0.5 typography-ui-label font-medium text-muted-foreground';

/**
 * Small heading above a run of session rows: Timeline's date buckets and the
 * Threads and By folder sections. With `onToggle` it collapses its section;
 * the count and chevron sit beside the label so the heading keeps its shape.
 */
export const SidebarSectionHeading = ({
  label,
  first = false,
  count,
  expanded,
  onToggle,
}: {
  label: string;
  /** The first heading in the list sits closer to the top. */
  first?: boolean;
  count?: number;
  expanded?: boolean;
  onToggle?: () => void;
}) => {
  const spacing = first ? 'pt-1' : 'pt-3';
  const countLabel = typeof count === 'number' ? (
    <span className="font-normal tabular-nums text-subtle-foreground">{count}</span>
  ) : null;
  if (!onToggle) {
    return (
      <div role="heading" aria-level={3} data-motion-key={`heading:${label}`} className={cn(sectionHeadingClassName, spacing, 'flex items-center gap-1.5')}>
        {label}
        {countLabel}
      </div>
    );
  }
  return (
    <div role="heading" aria-level={3} data-motion-key={`heading:${label}`} className={spacing}>
      {/* A shelf heading is a row-sized control, set like a folder header:
          label and count on the left, the open/closed chevron on the right edge. */}
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="group/heading flex h-7 w-full select-none items-center gap-1.5 rounded-md px-3 text-left typography-ui-label font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
      >
        {label}
        {countLabel}
        <DisclosureChevron open={expanded === true} className="ml-auto text-muted-foreground group-hover/heading:text-foreground" />
      </button>
    </div>
  );
};
