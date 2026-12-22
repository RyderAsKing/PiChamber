import React from 'react';

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { Icon } from '@/components/icon/Icon';
import { useLastRequest } from '@/hooks/useLastRequest';
import { useLoaded } from '@/hooks/useLoaded';
import type { GitConflict } from './BranchUpdate';
import { assignLanes } from './gitGraph';
import { HistoryCommitRow, type CommitOperation } from './HistoryCommitRow';
import type { GitRepository } from './useGitRepository';

type Mode = 'history' | 'graph';

interface HistoryProps {
  mode: Mode;
  repository: GitRepository;
  onClose: () => void;
  onConflict: (conflict: GitConflict) => void;
}

const History: React.FC<HistoryProps> = ({ mode, repository, onClose, onConflict }) => {
  const { git, directory, currentBranch, branchBase, refresh } = repository;
  const [count, setCount] = React.useState(mode === 'graph' ? 100 : 25);
  const { data, error, isLoading, reload } = useLoaded(React.useMemo(() => async () => {
    if (mode === 'graph') return { commits: (await git.getGitLog(directory, { all: true, maxCount: count })).all, onBranch: 0 };
    const [{ all: commits }, own] = await Promise.all([
      git.getGitLog(directory, { maxCount: count }),
      // Only marks where the branch begins, which the list can do without.
      branchBase ? git.getGitLog(directory, { from: branchBase, to: 'HEAD', maxCount: count }).catch(() => null) : null,
    ]);
    const ownHashes = new Set(own?.all.map((commit) => commit.hash));
    const firstOther = commits.findIndex((commit) => !ownHashes.has(commit.hash));
    return { commits, onBranch: firstOther === -1 ? commits.length : firstOther };
  }, [branchBase, count, directory, git, mode]));

  const laned = React.useMemo(() => (mode === 'graph' && data ? assignLanes(data.commits) : []), [data, mode]);
  const lanes = Math.max(1, ...laned.map(({ lane }) => lane + 1));

  const finish = () => {
    onClose();
    void refresh();
  };
  const stopOnConflict = (operation: CommitOperation, files: string[]) => {
    finish();
    if (operation === 'merge' || operation === 'rebase') onConflict({ operation, files });
    else toast.error('Conflict', { description: `Conflicts in: ${files.join(', ') || 'unknown files'}. Resolve them and commit, or give up with git ${operation} --abort.` });
  };

  return (
    <>
      <DialogHeader>
        <div className="flex items-center justify-between gap-2">
          <DialogTitle>{mode === 'graph' ? 'Graph' : 'History'}</DialogTitle>
          <Button type="button" variant="ghost" size="sm" className="mr-6 h-7 shrink-0 gap-1.5 px-2" onClick={reload} disabled={isLoading}>
            {isLoading ? <WorkingMark className="size-4" /> : <Icon name="refresh" className="size-4" />}
            Refresh
          </Button>
        </div>
        <DialogDescription>Browse recent commits and inspect changed files.</DialogDescription>
      </DialogHeader>
      {error ? <p className="typography-meta text-status-error">{`Failed to load commits: ${error}`}</p> : null}
      <ScrollableOverlay outerClassName="min-h-0 flex-1 max-h-none" className="h-full w-full">
        {data?.commits.length === 0 ? <p className="p-4 text-center typography-ui-label text-muted-foreground">No commits found</p> : null}
        <ul className="divide-y divide-border/60">
          {data?.commits.map((entry, index) => (
            <React.Fragment key={entry.hash}>
              <HistoryCommitRow
                entry={entry}
                repository={repository}
                graph={laned[index] && { laned: laned[index], lanes }}
                onDone={finish}
                onConflict={stopOnConflict}
              />
              {index === data.onBranch - 1 ? (
                <li className="flex items-center justify-center gap-1 px-3 py-1.5 typography-micro text-muted-foreground" aria-hidden>
                  <span className="truncate" title={currentBranch ?? undefined}>{currentBranch}</span>
                  <Icon name="arrow-up" className="size-3.5" />
                </li>
              ) : null}
            </React.Fragment>
          ))}
        </ul>
        {data && data.commits.length >= count ? (
          <div className="flex justify-center border-t border-border/40 py-2">
            <Button type="button" variant="ghost" size="xs" onClick={() => setCount(count + 25)} disabled={isLoading} className="px-3 text-muted-foreground hover:text-foreground">
              {isLoading ? 'Loading...' : 'Load more'}
            </Button>
          </div>
        ) : null}
      </ScrollableOverlay>
    </>
  );
};

/** The branch's recent commits, or every branch's as a graph whose commits can be acted on. */
export const GitHistoryDialog: React.FC<Omit<HistoryProps, 'mode'> & { mode: Mode | null }> = ({ mode, ...props }) => {
  const shown = useLastRequest(mode);
  return (
    <Dialog open={mode !== null} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <DialogContent className="flex h-[90vh] max-h-[90vh] max-w-5xl flex-col overflow-hidden">
        {shown ? <History key={shown} mode={shown} {...props} /> : null}
      </DialogContent>
    </Dialog>
  );
};
