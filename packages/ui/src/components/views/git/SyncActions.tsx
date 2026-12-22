import React from 'react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/icon/Icon';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { cn } from '@/lib/utils';
import { useDeviceInfo } from '@/lib/device';
import type { GitActions } from './useGitActions';
import type { GitRepository } from './useGitRepository';

interface GitActionProps {
  repository: GitRepository;
  actions: GitActions;
}

/** "Fetch from <remote>" menu rows. */
export const FetchRemoteItems: React.FC<GitActionProps> = ({ repository, actions }) => repository.remotes.map((remote) => (
  <DropdownMenuItem key={remote.name} disabled={actions.syncAction !== null} onSelect={() => void actions.fetchRemote(remote)}>
    <div className="flex w-full min-w-0 items-center gap-2">
      <Icon name="refresh" className="size-4 text-muted-foreground" />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="typography-ui-label text-foreground">{`Fetch from ${remote.name}`}</span>
        <span className="truncate typography-meta text-muted-foreground">{remote.fetchUrl}</span>
      </div>
    </div>
  </DropdownMenuItem>
));

interface SyncActionsProps extends GitActionProps {
  /** Only the sync button, without its word, for a header whose own menu has the fetch rows. */
  compact?: boolean;
}

export const SyncActions: React.FC<SyncActionsProps> = ({ compact = false, repository, actions }) => {
  const { status, files, remotes, syncRemote } = repository;
  const { syncAction, commitAction } = actions;
  const { isMobile, isTablet } = useDeviceInfo();
  const isTouch = isMobile || isTablet;
  const ahead = status?.ahead ?? 0;
  const behind = status?.behind ?? 0;
  const mustSaveFirst = behind > 0 && files.length > 0;
  const isBusy = syncAction !== null || commitAction !== null;
  const upstream = status?.upstreamComparison;
  const label = [compact ? null : 'sync', behind > 0 && `↓${behind}`, ahead > 0 && `↑${ahead}`].filter(Boolean).join(' ');
  const hint = !syncRemote ? 'No remotes configured'
    : mustSaveFirst ? 'Commit or stash your changes before syncing'
    : (ahead + behind > 0 ? `Sync Changes (${behind} down, ${ahead} up)` : 'Sync changes') + (compact && upstream ? `. Compared with ${upstream.remote}/${upstream.branch}` : '');

  return (
    <div className="inline-flex items-center gap-1">
      <Tooltip>
        <TooltipTrigger asChild>
          {/* A disabled button gets no hover or focus of its own. */}
          <span className="inline-flex" tabIndex={mustSaveFirst ? 0 : undefined}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => { if (syncRemote) void actions.sync(syncRemote); }}
              disabled={isBusy || !syncRemote || mustSaveFirst}
              className={cn('shrink-0 gap-1.5 tabular-nums', isTouch ? 'h-9' : 'h-8', label ? 'px-2' : 'aspect-square p-0')}
              aria-label="Sync changes"
            >
              {syncAction === 'sync' ? <WorkingMark className="size-4" /> : <Icon name="refresh" className="size-4" />}
              {label ? <span className="whitespace-nowrap">{label}</span> : null}
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent sideOffset={8}>{hint}</TooltipContent>
      </Tooltip>
      {compact ? null : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={cn('shrink-0 p-0', isTouch ? 'size-9' : 'size-8')}
              disabled={isBusy || remotes.length === 0}
              aria-label="More sync actions"
            >
              <Icon name="more" className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-h-[320px] w-[min(360px,calc(100vw-2rem))] overflow-y-auto">
            <FetchRemoteItems repository={repository} actions={actions} />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
};
