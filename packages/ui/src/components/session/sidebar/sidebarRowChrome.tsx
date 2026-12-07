import React from 'react';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { cn } from '@/lib/utils';

import {
  sidebarSessionRowClassName,
  sidebarSessionRowClassNameMobile,
  sidebarRowIconClass,
  sidebarRowLabelClass,
} from './utils';
import { SessionRowVariantContext, treeRowGapClassName, treeRowSpacingClassName } from './sessionRowVariant';

export const SidebarSessionLikeButton = ({
  icon,
  children,
  onClick,
  className,
  mobileVariant = false,
}: {
  icon: IconName;
  children: React.ReactNode;
  onClick: () => void;
  className?: string;
  mobileVariant?: boolean;
}): React.ReactNode => {
  const isTree = React.useContext(SessionRowVariantContext) === 'tree';
  return (
    <button
      type="button"
      onClick={onClick}
      data-sidebar-tree-row={isTree ? '' : undefined}
      className={cn(
        mobileVariant ? sidebarSessionRowClassNameMobile : sidebarSessionRowClassName,
        isTree && treeRowGapClassName,
        isTree && treeRowSpacingClassName,
        className,
      )}
    >
      <Icon name={icon} className={cn(sidebarRowIconClass(mobileVariant), 'text-muted-foreground')} />
      <span className={cn(sidebarRowLabelClass(mobileVariant), 'flex-1 text-muted-foreground')}>{children}</span>
    </button>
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
  inline = null,
  actions = null,
}: {
  label: string;
  /** The first heading in the list sits closer to the top. */
  first?: boolean;
  count?: number;
  expanded?: boolean;
  onToggle?: () => void;
  /** A control right after the count, such as the Archived shelf's active filter. */
  inline?: React.ReactNode;
  /** Controls just left of the chevron, such as the Archived shelf's filter menu. */
  actions?: React.ReactNode;
}) => {
  const spacing = first ? 'pt-1' : 'pt-3';
  const countLabel = typeof count === 'number' ? (
    <span className="font-normal tabular-nums text-subtle-foreground">{count}</span>
  ) : null;
  if (!onToggle) {
    return (
      <div role="heading" aria-level={3} className={cn(sectionHeadingClassName, spacing, 'flex items-center gap-1.5')}>
        {label}
        {countLabel}
      </div>
    );
  }
  const hasControls = Boolean(inline || actions);
  return (
    <div role="heading" aria-level={3} className={spacing}>
      {/* A shelf heading is a row-sized control, set like a folder header:
          label and count on the left, the open/closed chevron on the right
          edge. The label and chevron buttons reach under the row's px-3 inset
          with negative margins, so clicking the inset toggles the shelf and
          the text keeps its offset. Without controls the label button fills
          the row. With them, the label keeps its width, the inline control
          follows the count, and a pointer-only filler takes the blank space
          up to the actions, so every blank part of the row still toggles. The
          min height lets mobile touch targets grow the row instead of
          overflowing it. */}
      <div className="group/heading flex min-h-7 w-full items-center gap-1.5 rounded-md px-3 typography-ui-label font-medium text-muted-foreground">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={onToggle}
          className={cn(
            '-ml-3 flex items-center gap-1.5 self-stretch whitespace-nowrap rounded-md pl-3 text-left transition-colors hover:text-foreground group-hover/heading:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
            hasControls ? 'shrink-0' : 'min-w-0 flex-1 overflow-hidden',
          )}
        >
          {label}
          {countLabel}
        </button>
        {inline}
        {hasControls ? (
          <button
            type="button"
            aria-hidden={true}
            tabIndex={-1}
            onClick={onToggle}
            className="min-w-2 flex-1 self-stretch"
          />
        ) : null}
        {actions}
        <button
          type="button"
          aria-hidden={true}
          tabIndex={-1}
          onClick={onToggle}
          className={cn('-mr-3 shrink-0 self-stretch pr-3', !hasControls && 'ml-auto')}
        >
          <Icon
            name={expanded ? 'arrow-down-s' : 'arrow-right-s'}
            className="size-4 shrink-0 text-muted-foreground group-hover/heading:text-foreground"
          />
        </button>
      </div>
    </div>
  );
};
