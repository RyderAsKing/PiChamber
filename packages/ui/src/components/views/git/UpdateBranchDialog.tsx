import React from 'react';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { dropdownTriggerVariants } from '@/components/ui/dropdown-trigger';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { Icon } from '@/components/icon/Icon';
import { errorMessage } from '@/lib/errorMessage';
import { cn } from '@/lib/utils';
import { BranchCommand } from './BranchCommand';
import type { BranchUpdateRequest, IntegrateOperation } from './BranchUpdate';
import type { GitRepository } from './useGitRepository';

const OPERATIONS = [
  { id: 'merge', icon: 'git-merge', label: 'Merge', description: 'Create a merge commit and preserve branch history.' },
  { id: 'rebase', icon: 'git-branch', label: 'Rebase', description: 'Replay your commits on top of the selected branch.' },
] as const;

interface Step {
  text: string;
  state: 'running' | 'done' | 'failed';
}

interface UpdateBranchDialogProps {
  open: boolean;
  onClose: () => void;
  repository: GitRepository;
  /** Merges or rebases and says what it did; null when another dialog takes over. */
  onUpdate: (request: BranchUpdateRequest) => Promise<string | null>;
}

export const UpdateBranchDialog: React.FC<UpdateBranchDialogProps> = ({ open, onClose, repository, onUpdate }) => {
  const { git, directory, currentBranch, localBranches, remoteBranches, remotes, updateTarget, refresh } = repository;
  const [operation, setOperation] = React.useState<IntegrateOperation>('merge');
  const [picked, setPicked] = React.useState<string | null>(null);
  const [isPicking, setIsPicking] = React.useState(false);
  const [steps, setSteps] = React.useState<Step[]>([]);
  const isRunning = steps.at(-1)?.state === 'running';
  const branch = picked ?? [...remoteBranches, ...localBranches].find((name) => name === updateTarget && name !== currentBranch) ?? null;
  // A branch a remote has too is offered as the remote has it, which is fetched first.
  const onRemotes = new Set(remoteBranches.map((name) => name.slice(name.indexOf('/') + 1)));

  /** Adds a step, in place of the running one it follows from. */
  const say = (text: string, state: Step['state']) => setSteps((last) => [...last.filter((step) => step.state !== 'running'), { text, state }]);

  const run = async () => {
    if (!branch) return;
    try {
      const remote = remotes.find(({ name }) => branch.startsWith(`${name}/`));
      if (remote && remoteBranches.includes(branch)) {
        say(`Fetching ${branch}...`, 'running');
        await git.gitFetch(directory, { remote: remote.name, branch: branch.slice(remote.name.length + 1) });
        say(`Fetched ${branch}`, 'done');
      }
      say(operation === 'merge' ? `Merging ${branch} into ${currentBranch}...` : `Rebasing ${currentBranch} onto ${branch}...`, 'running');
      const done = await onUpdate({ operation, branch });
      if (!done) {
        onClose();
        await refresh();
        return;
      }
      say(done, 'done');
      say('Refreshing repository status...', 'running');
      await refresh();
      say('Repository status updated', 'done');
    } catch (error) {
      say(errorMessage(error), 'failed');
    }
  };

  return (
    <Dialog
      open={open}
      // The steps stay in view until they are through.
      onOpenChange={(next) => { if (!next && !isRunning) onClose(); }}
      onOpenChangeComplete={(isNowOpen) => { if (!isNowOpen) setSteps([]); }}
    >
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Update branch</DialogTitle>
          <DialogDescription>
            Bring the latest changes into <span className="font-mono text-foreground">{currentBranch}</span>.
          </DialogDescription>
        </DialogHeader>
        {steps.length > 0 ? (
          <div className="space-y-3">
            <ul className="space-y-2" aria-live="polite">
              {steps.map(({ text, state }) => (
                <li key={text} className={cn('flex items-start gap-2 typography-meta', state === 'failed' ? 'text-status-error' : state === 'done' ? 'text-muted-foreground' : 'text-foreground')}>
                  {state === 'running'
                    ? <WorkingMark size="sm" className="mt-0.5 size-3.5 shrink-0 text-primary" />
                    : <Icon name={state === 'done' ? 'check' : 'close'} className={cn('mt-0.5 size-3.5 shrink-0', state === 'done' && 'text-status-success')} />}
                  <span className="min-w-0 break-words">{text}</span>
                </li>
              ))}
            </ul>
            <div className="flex justify-end">
              <Button variant="default" size="sm" onClick={onClose} disabled={isRunning}>{steps.at(-1)?.state === 'failed' ? 'Close' : 'Done'}</Button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              {OPERATIONS.map(({ id, icon, label, description }) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={operation === id}
                  onClick={() => setOperation(id)}
                  className={cn(
                    'flex flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors',
                    operation === id ? 'border-primary bg-primary/5 text-foreground' : 'border-border text-muted-foreground hover:bg-interactive-hover/50',
                  )}
                >
                  <span className="flex items-center gap-2 typography-ui-label">
                    <Icon name={icon} className={cn('size-4', operation === id && 'text-primary')} />
                    {label}
                  </span>
                  <span className="typography-micro text-muted-foreground">{description}</span>
                </button>
              ))}
            </div>
            <div className="flex flex-col gap-2">
              <p className="typography-meta text-muted-foreground">
                {operation === 'merge' ? `Branch to merge into ${currentBranch}` : `Branch to rebase ${currentBranch} onto`}
              </p>
              <DropdownMenu open={isPicking} onOpenChange={setIsPicking} modal={false}>
                <DropdownMenuTrigger asChild>
                  <button type="button" className={cn(dropdownTriggerVariants({ size: 'default' }), 'w-full')}>
                    <span className={cn('truncate', !branch && 'text-muted-foreground')}>{branch ?? 'Select branch'}</span>
                    <Icon name="arrow-down-s" className="size-4 shrink-0 opacity-60" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" sideOffset={6} className="flex max-h-[min(var(--available-height),24rem)] w-[var(--anchor-width)] flex-col overflow-hidden p-0">
                  <BranchCommand
                    localBranches={localBranches.filter((name) => name !== currentBranch && !onRemotes.has(name))}
                    remoteBranches={remoteBranches}
                    onSelect={(name) => {
                      setPicked(name);
                      setIsPicking(false);
                    }}
                  />
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            <div className="flex justify-end">
              <Button variant="default" size="sm" onClick={() => void run()} disabled={!branch}>{operation === 'merge' ? 'Merge' : 'Rebase'}</Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
};
