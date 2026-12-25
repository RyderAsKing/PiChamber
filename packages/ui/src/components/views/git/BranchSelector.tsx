import React from 'react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { CommandItem } from '@/components/ui/command';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Icon } from '@/components/icon/Icon';
import { MiddleTruncate } from '@/components/ui/MiddleTruncate';
import { WorkingMark } from '@/components/ui/WorkingMark';
import type { GitRemote } from '@/lib/api/types';
import { isIMECompositionEvent } from '@/lib/ime';
import { BranchCommand } from './BranchCommand';
import type { GitActions } from './useGitActions';
import type { GitRepository } from './useGitRepository';

const toBranchName = (value: string): string => value
  .trim()
  .replace(/[^A-Za-z0-9._/-]+/g, '-')
  .replace(/-+/g, '-')
  .replace(/-*\/[-/]*/g, '/')
  .replace(/^[-/]+|[-/]+$/g, '');

const ICON_BUTTON = 'shrink-0 text-muted-foreground hover:text-foreground disabled:opacity-50';

/** The "Create new branch" row, which becomes a name field and, with several remotes, a choice of where to push it. */
const CreateBranch: React.FC<{ remotes: GitRemote[]; onCreate: GitActions['createBranch']; onDone: () => void }> = ({ remotes, onCreate, onDone }) => {
  const [step, setStep] = React.useState<'closed' | 'name' | 'remote'>('closed');
  const [typed, setTyped] = React.useState('');
  const [isCreating, setIsCreating] = React.useState(false);
  const name = toBranchName(typed);

  const create = async (remote: GitRemote | undefined) => {
    setIsCreating(true);
    try {
      await onCreate(name, remote);
      onDone();
    } catch {
      // It has been said why. The name stays, to try again.
    }
    setIsCreating(false);
  };
  const submit = () => {
    if (!name || isCreating) return;
    if (remotes.length > 1) setStep('remote');
    else void create(remotes[0]);
  };

  if (step === 'closed') {
    return (
      <CommandItem onSelect={() => setStep('name')}>
        <Icon name="add" className="size-4" />
        <span>Create new branch...</span>
      </CommandItem>
    );
  }
  if (step === 'name') {
    return (
      <div className="flex items-center gap-2 rounded-lg px-2 py-1.5">
        <input
          autoFocus
          placeholder="New branch name"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          onKeyDown={(event) => {
            // The menu would take letters as a search for its rows.
            event.stopPropagation();
            if (isIMECompositionEvent(event)) return;
            if (event.key === 'Enter') submit();
            else if (event.key === 'Escape') setStep('closed');
            else return;
            event.preventDefault();
          }}
          className="min-w-0 flex-1 bg-transparent typography-meta outline-none placeholder:text-muted-foreground"
        />
        <button type="button" onClick={submit} disabled={!name || isCreating} className={ICON_BUTTON} aria-label="Create branch">
          {isCreating ? <WorkingMark className="size-4" /> : <Icon name="add" className="size-4" />}
        </button>
        <button type="button" onClick={() => setStep('closed')} disabled={isCreating} className={ICON_BUTTON} aria-label="Cancel">
          <Icon name="close" className="size-4" />
        </button>
      </div>
    );
  }
  return (
    <div className="px-2 py-1.5">
      <div className="mb-2 flex items-center gap-2">
        <button type="button" onClick={() => setStep('name')} disabled={isCreating} className={ICON_BUTTON} aria-label="Back">
          <Icon name="arrow-left" className="size-4" />
        </button>
        <span className="typography-meta text-muted-foreground">
          Push <span className="font-medium text-foreground">{name}</span> to
        </span>
        {isCreating ? <WorkingMark size="sm" className="size-3" /> : null}
      </div>
      <div className="flex flex-col gap-1">
        {remotes.map((remote) => (
          <button
            key={remote.name}
            type="button"
            onClick={() => void create(remote)}
            disabled={isCreating}
            className="flex flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-interactive-hover disabled:opacity-50"
          >
            <span className="typography-ui-label text-foreground">{remote.name}</span>
            <span className="max-w-full truncate typography-micro text-muted-foreground">{remote.pushUrl}</span>
          </button>
        ))}
      </div>
    </div>
  );
};

export const BranchSelector: React.FC<{ repository: GitRepository; actions: GitActions }> = ({ repository, actions }) => {
  const { currentBranch, localBranches, remoteBranches, remotes, branchInfo } = repository;
  const [isOpen, setIsOpen] = React.useState(false);

  return (
    <DropdownMenu open={isOpen} onOpenChange={setIsOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className="h-8 min-w-0 max-w-full justify-start gap-1.5 px-2 py-1">
              <Icon name="git-branch" className="size-4 text-primary" />
              {/* Branch names share long prefixes; keep both ends readable. */}
              <MiddleTruncate value={currentBranch || 'Detached HEAD'} className="min-w-0 font-medium text-left" />
              <Icon name="arrow-down-s" className="size-4 opacity-60" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent sideOffset={8}>Current branch</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="start" className="flex max-h-[60vh] w-72 flex-col p-0">
        <BranchCommand
          localBranches={localBranches}
          remoteBranches={remoteBranches}
          onSelect={(branch) => {
            setIsOpen(false);
            void actions.checkout(branch);
          }}
          describe={(branch) => {
            const { ahead = 0, behind = 0 } = branchInfo?.[branch] ?? {};
            return {
              detail: ahead + behind > 0 ? `${ahead} ahead · ${behind} behind` : undefined,
              mark: branch === currentBranch ? 'Current' : undefined,
            };
          }}
        >
          <CreateBranch remotes={remotes} onCreate={actions.createBranch} onDone={() => setIsOpen(false)} />
        </BranchCommand>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
