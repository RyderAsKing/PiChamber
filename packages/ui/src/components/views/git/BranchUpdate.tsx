import React from 'react';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { errorMessage } from '@/lib/errorMessage';
import { ConflictDialog } from './ConflictDialog';
import { isConflictedStatusFile } from './gitStatusPredicates';
import { StashDialog } from './StashDialog';
import { UpdateBranchDialog } from './UpdateBranchDialog';
import type { GitRepository } from './useGitRepository';

export type IntegrateOperation = 'merge' | 'rebase';

export interface GitConflict {
  operation: IntegrateOperation;
  files: string[];
}

export interface BranchUpdateRequest {
  operation: IntegrateOperation;
  branch: string;
}

const UNSAVED_CHANGES = /uncommitted changes|local changes|commit your changes or stash|unstaged changes|cannot pull with rebase/i;

interface BranchUpdateProps {
  repository: GitRepository;
  /** Whether the Update branch dialog is open. */
  isOpen: boolean;
  onClose: () => void;
  /** Conflicts to show, also of a merge or rebase begun from the graph. */
  conflict: GitConflict | null;
  onConflict: (conflict: GitConflict | null) => void;
}

/** Merging or rebasing: starting it, stashing first if need be, and finishing one that stopped on conflicts. */
export const BranchUpdate: React.FC<BranchUpdateProps> = ({ repository, isOpen, onClose, conflict, onConflict }) => {
  const { git, directory, status, files, currentBranch, refresh } = repository;
  const [stashFirst, setStashFirst] = React.useState<BranchUpdateRequest | null>(null);
  const [finishing, setFinishing] = React.useState<'continue' | 'abort' | null>(null);

  /** Says what it did, or null when it stopped on conflicts, which then show. */
  const integrate = async ({ operation, branch }: BranchUpdateRequest): Promise<string | null> => {
    const result = await (operation === 'merge' ? git.merge(directory, { branch }) : git.rebase(directory, { onto: branch }));
    if (result.conflict) {
      onConflict({ operation, files: result.conflictFiles ?? [] });
      return null;
    }
    return operation === 'merge' ? `Merged ${branch} into ${currentBranch}` : `Rebased ${currentBranch} onto ${branch}`;
  };

  /** Hands over to the stash dialog when unsaved work is in the way. */
  const update = async (request: BranchUpdateRequest) => {
    try {
      return await integrate(request);
    } catch (error) {
      if (!UNSAVED_CHANGES.test(errorMessage(error))) throw error;
      setStashFirst(request);
      return null;
    }
  };

  const stashAndUpdate = async (request: BranchUpdateRequest, restoreAfter: boolean) => {
    await git.stash(directory, { message: `Auto-stash before ${request.operation} with ${request.branch}`, includeUntracked: true });
    const restore = async () => {
      if (!restoreAfter) return false;
      try {
        await git.stashPop(directory);
        return true;
      } catch (error) {
        toast.error('Your changes are still stashed', { description: errorMessage(error) });
        return false;
      }
    };
    try {
      const done = await integrate(request);
      if (done) {
        toast.success(done);
        if (await restore()) toast.success('Stashed changes restored');
      } else if (restoreAfter) toast.info('Your changes stay stashed until you restore them');
    } catch (error) {
      await restore();
      throw error;
    } finally {
      await refresh();
    }
  };

  const finish = async (operation: IntegrateOperation, how: 'continue' | 'abort') => {
    const name = operation === 'merge' ? 'Merge' : 'Rebase';
    setFinishing(how);
    try {
      if (how === 'abort') {
        await (operation === 'merge' ? git.abortMerge(directory) : git.abortRebase(directory));
        toast.success(`${name} aborted`);
      } else {
        const result = await (operation === 'merge' ? git.continueMerge(directory) : git.continueRebase(directory));
        if (result.conflict) {
          onConflict({ operation, files: result.conflictFiles ?? [] });
          toast.error(`${name} conflicts detected`);
        } else toast.success(operation === 'merge' ? 'Merge completed' : 'Rebase step completed');
      }
    } catch (error) {
      toast.error(errorMessage(error));
    }
    await refresh();
    setFinishing(null);
  };

  const merge = status?.mergeInProgress;
  const rebase = status?.rebaseInProgress;
  const running: IntegrateOperation | null = merge?.head ? 'merge' : rebase?.headName || rebase?.onto ? 'rebase' : null;
  const conflicted = files.filter(isConflictedStatusFile).map((file) => file.path);

  return (
    <>
      {running ? (
        <div className="mx-4 mt-3 flex flex-col gap-3 rounded-lg border border-[var(--status-warning-border)] p-3">
          <div className="min-w-0">
            <p className="typography-label text-status-warning">
              {`${running === 'merge' ? 'Merge' : 'Rebase'} in progress`}
              {conflicted.length > 0 ? `: ${conflicted.length} ${conflicted.length === 1 ? 'conflict' : 'conflicts'}` : null}
            </p>
            <p className="break-words typography-micro text-muted-foreground">
              {running === 'merge' ? merge?.message || `Merging ${merge?.head}` : `Rebasing ${rebase?.headName || currentBranch} onto ${rebase?.onto}`}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="min-w-0 flex-1 typography-micro text-muted-foreground">
              {conflicted.length > 0 ? 'Resolve conflicts, then continue the operation.' : 'All conflicts resolved. Continue to finish the operation.'}
            </p>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button variant="ghost" size="sm" onClick={() => void finish(running, 'abort')} disabled={finishing !== null}>
                {finishing === 'abort' ? <WorkingMark className="size-4" /> : null}
                Abort
              </Button>
              {conflicted.length > 0 ? (
                <Button variant="default" size="sm" onClick={() => onConflict({ operation: running, files: conflicted })} disabled={finishing !== null}>
                  Resolve with AI
                </Button>
              ) : (
                <Button variant="default" size="sm" onClick={() => void finish(running, 'continue')} disabled={finishing !== null}>
                  {finishing === 'continue' ? <WorkingMark className="size-4" /> : null}
                  Continue
                </Button>
              )}
            </div>
          </div>
        </div>
      ) : null}
      <UpdateBranchDialog open={isOpen} onClose={onClose} repository={repository} onUpdate={update} />
      <ConflictDialog conflict={conflict} directory={directory} onAbort={(operation) => void finish(operation, 'abort')} onClose={() => onConflict(null)} />
      <StashDialog request={stashFirst} onConfirm={stashAndUpdate} onClose={() => setStashFirst(null)} />
    </>
  );
};
