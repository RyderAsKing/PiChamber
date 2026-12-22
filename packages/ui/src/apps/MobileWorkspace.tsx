import React from 'react';
import { motion } from 'motion/react';

import { Icon } from '@/components/icon/Icon';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import { TerminalView } from '@/components/views/TerminalView';
import { prefersReducedMotion } from '@/lib/device';
import { FilesView, GitView, IssuesSurface, PullRequestsSurface } from '@/lib/lazyViews';
import { CONTEXT_SURFACES } from '@/lib/surfaces/registry';
import { cn } from '@/lib/utils';
import { MobileSurfaceHeader } from './MobileSurfaceHeader';
import type { MobileWorkspaceTab, MobileWorkspaceTabDef } from './mobileWorkspaceTabs';

/** The drawer's top row. On a tablet with room for a side panel the header has the tabs instead. */
export const MobileWorkspaceTabStrip: React.FC<{
  tabs: readonly MobileWorkspaceTabDef[];
  tab: MobileWorkspaceTab;
  onTabChange: (tab: MobileWorkspaceTab) => void;
  onClose: () => void;
}> = ({ tabs, tab, onTabChange, onClose }) => {
  const selectionLayoutId = `mobile-workspace-tab-${React.useId()}`;
  const reducedMotion = prefersReducedMotion();
  const transition = reducedMotion
    ? { duration: 0 }
    : { type: 'spring' as const, stiffness: 520, damping: 40, mass: 0.8 };

  return (
    <div className="flex h-[var(--oc-header-height,56px)] shrink-0 items-center gap-1 px-2">
      <div className="flex min-w-0 flex-1 items-center gap-0.5 py-1 overflow-x-auto overflow-y-hidden scrollbar-none" role="tablist" aria-label="Workspace" data-no-drawer-swipe="true">
        {tabs.map((item) => {
          const isActive = tab === item.id;
          return (
            <motion.button
              key={item.id}
              layout="position"
              transition={transition}
              type="button"
              role="tab"
              aria-selected={isActive}
              aria-label={item.label}
              onClick={() => onTabChange(item.id)}
              className={cn(
                'relative flex min-h-[44px] items-center justify-center gap-1 rounded-lg py-2 typography-ui-label transition-colors',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
                // Inactive tabs are 44px icon targets; the active tab adds its
                // label and sizes to it rather than filling the strip.
                isActive
                  ? 'min-w-0 shrink px-2.5 text-foreground'
                  : 'size-11 shrink-0 text-muted-foreground hover:bg-interactive-hover hover:text-foreground',
              )}
            >
              {isActive ? (
                <motion.span
                  layoutId={selectionLayoutId}
                  transition={transition}
                  className="absolute inset-0 bg-interactive-selection"
                  // Inline, where motion can keep it round while the pill changes size.
                  style={{ borderRadius: 8 }}
                  aria-hidden="true"
                />
              ) : null}
              <Icon name={item.icon} className="relative size-5 shrink-0" />
              {isActive ? (
                <motion.span
                  initial={reducedMotion ? false : { opacity: 0, x: -4 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={transition}
                  className="relative truncate"
                >
                  {item.label}
                </motion.span>
              ) : null}
            </motion.button>
          );
        })}
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label="Close workspace panel"
        className="flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
      >
        <Icon name="close" className="size-5" />
      </button>
    </div>
  );
};

/** A GitHub list under the shared header row, which holds the list's own buttons while it shows. */
const GitHubPane: React.FC<{ tab: 'pull-requests' | 'issues'; visible: boolean }> = ({ tab, visible }) => {
  const [headerSlot, setHeaderSlot] = React.useState<HTMLDivElement | null>(null);
  const surface = CONTEXT_SURFACES.find(({ id }) => id === tab);
  const headerActionsSlot = visible ? headerSlot : null;
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <MobileSurfaceHeader
        icon={surface?.icon}
        title={surface?.label}
        actions={<div ref={setHeaderSlot} className="flex items-center gap-1" />}
      />
      <div className="min-h-0 flex-1">
        {tab === 'pull-requests'
          ? <PullRequestsSurface hideFilesTab headerActionsSlot={headerActionsSlot} headerActionsPresentation="drawer" />
          : <IssuesSurface headerActionsSlot={headerActionsSlot} headerActionsPresentation="drawer" />}
      </div>
    </div>
  );
};

/**
 * The workspace's panes, in the phone's drawer or beside the chat on a tablet.
 * A pane mounts when its tab is first opened and then stays, so an open diff,
 * an edited file, a terminal or a pull request is still there on the way back.
 */
export const MobileWorkspace = React.memo(function MobileWorkspace({ open, tab, changesDiff }: {
  open: boolean;
  tab: MobileWorkspaceTab;
  /** Opens Changes at this file. */
  changesDiff: { path: string; staged: boolean } | null;
}) {
  const [visited, setVisited] = React.useState<readonly MobileWorkspaceTab[]>([]);
  if (open && !visited.includes(tab)) setVisited([...visited, tab]);

  const renderPane = (id: MobileWorkspaceTab) => {
    const visible = open && tab === id;
    switch (id) {
      case 'changes':
        return (
          <GitView
            key={changesDiff ? `${changesDiff.path}:${changesDiff.staged}` : 'list'}
            isActive={visible}
            chrome="mobile"
            initialDiffPath={changesDiff?.path ?? null}
            initialDiffStaged={changesDiff?.staged === true}
          />
        );
      case 'files':
        return <FilesView chrome="mobile" isVisible={visible} />;
      case 'terminal':
        return <TerminalView visible={visible} />;
      default:
        return <GitHubPane tab={id} visible={visible} />;
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-hidden bg-sidebar">
      {visited.map((id) => (
        <div key={id} className={cn('h-full', tab !== id && 'hidden')}>
          <ErrorBoundary>
            <React.Suspense fallback={null}>{renderPane(id)}</React.Suspense>
          </ErrorBoundary>
        </div>
      ))}
    </div>
  );
});
