import React from 'react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { useIsNarrow } from '@/hooks/useIsNarrow';
import { BranchSelector } from './BranchSelector';
import { FetchRemoteItems, SyncActions } from './SyncActions';
import { ChangeScopeSelector } from '../diff/ChangeScopeSelector';
import type { DiffHeaderControlsState } from '../DiffView';
import type { DiffScope } from '../diff/diffTypes';
import type { GitActions } from './useGitActions';
import type { GitRepository } from './useGitRepository';

export type GitDialog = 'history' | 'graph' | 'stashes' | 'update';

const VIEWS: Array<{ dialog: GitDialog; label: string; icon: IconName }> = [
  { dialog: 'history', label: 'History', icon: 'history' },
  { dialog: 'graph', label: 'Graph', icon: 'git-branch' },
  { dialog: 'stashes', label: 'Stashes', icon: 'archive-stack' },
  { dialog: 'update', label: 'Update branch', icon: 'git-merge' },
];

/** Below this header width, an idle sync button moves into the overflow menu. */
const NARROW_HEADER_WIDTH = 420;

interface GitUnifiedHeaderProps {
  repository: GitRepository;
  actions: GitActions;
  diffScope: DiffScope;
  onDiffScopeChange: (scope: DiffScope) => void;
  onOpen: (dialog: GitDialog) => void;
  /** The view options of the diff below, once there is one. */
  diff: DiffHeaderControlsState | null;
}

/** The Git panel's one header row: branch, change scope, sync, and a menu with everything else. */
export const GitUnifiedHeader: React.FC<GitUnifiedHeaderProps> = ({ repository, actions, diffScope, onDiffScopeChange, onOpen, diff }) => {
  const { status, files, staged, working, currentBranch, branchBase, syncRemote, remotes } = repository;
  const headerRef = React.useRef<HTMLDivElement | null>(null);
  // A narrow header gives the branch the room: sync folds into the menu unless it
  // has commits to move, since its counts are state worth seeing at a glance.
  const foldSync = useIsNarrow(headerRef, NARROW_HEADER_WIDTH) && !status?.ahead && !status?.behind;
  const hasDiffFiles = diff !== null && diff.totalCount > 0;

  return (
    <div ref={headerRef} className="flex min-w-0 flex-1 items-center gap-1">
      <div className="min-w-0 flex-shrink">
        <BranchSelector repository={repository} actions={actions} />
      </div>
      <ChangeScopeSelector
        scope={diffScope}
        counts={{
          all: files.length,
          working: working.length,
          staged: staged.length,
          turn: diff?.turnCount ?? 0,
          ...(branchBase && { branch: diff?.branchCount ?? 0 }),
        }}
        focusedFilePath={diff?.focusedFilePath ?? null}
        onScopeChange={onDiffScopeChange}
      />
      <div className="min-w-0 flex-1" />
      {foldSync ? null : <SyncActions compact repository={repository} actions={actions} />}
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="sm" className="size-8 shrink-0 px-0" aria-label="Repository views">
                <Icon name="more-fill" className="size-4" />
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent sideOffset={8}>Repository views</TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="end" className="max-w-[min(360px,calc(100vw-2rem))]">
          {foldSync && syncRemote ? (
            <DropdownMenuItem disabled={actions.syncAction !== null} onSelect={() => void actions.sync(syncRemote)}>
              <Icon name="refresh" className="size-4" />
              Sync changes
            </DropdownMenuItem>
          ) : null}
          <FetchRemoteItems repository={repository} actions={actions} />
          {remotes.length > 0 ? <DropdownMenuSeparator /> : null}
          {VIEWS.filter(({ dialog }) => dialog !== 'update' || currentBranch).map(({ dialog, label, icon }) => (
            <DropdownMenuItem key={dialog} onSelect={() => onOpen(dialog)}>
              <Icon name={icon} className="size-4" />
              {label}
            </DropdownMenuItem>
          ))}
          {diff ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={!hasDiffFiles} onSelect={diff.onExpandOrCollapseAll}>
                <Icon name="expand-up-down" className="size-4" />
                {diff.expandedCount > 0 ? 'Collapse all' : 'Expand all'}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!hasDiffFiles || diffScope === 'turn' || diffScope === 'branch'} onSelect={diff.onToggleLoadFullFiles}>
                <Icon name="file-download" className="size-4" />
                <span className="flex-1">Load full files</span>
                {diff.loadFullFiles ? <Icon name="check" className="size-4" /> : null}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!hasDiffFiles} onSelect={diff.onToggleWrapLines}>
                <Icon name="text-wrap" className="size-4" />
                <span className="flex-1">Wrap lines</span>
                {diff.wrapLines ? <Icon name="check" className="size-4" /> : null}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={diff.layoutMode === null} onSelect={diff.onToggleLayout}>
                <Icon name={diff.layoutMode === 'side-by-side' ? 'layout-column' : 'align-justify'} className="size-4" />
                {diff.layoutMode === 'side-by-side' ? 'Switch to unified view' : 'Switch to side-by-side view'}
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
};
