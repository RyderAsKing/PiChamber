import React from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Icon } from '@/components/icon/Icon';
import { issueWorktreeBranchName } from './issueLogic';
import type { StartSessionTarget } from '../agent/useStartSessionFromGitHubItem';

/**
 * Asks where a session about an issue should work. Either way the composer
 * is only filled in; nothing is sent.
 */
export const StartSessionDialog: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  issueNumber: number;
  issueTitle: string;
  onChoose: (target: StartSessionTarget) => void;
}> = ({ open, onOpenChange, issueNumber, issueTitle, onChoose }) => {
  const [target, setTarget] = React.useState<StartSessionTarget>('worktree');
  const branch = issueWorktreeBranchName(issueNumber, issueTitle);
  const choice = (id: StartSessionTarget, label: string, detail: React.ReactNode) => (
    <button
      type="button"
      role="radio"
      aria-checked={target === id}
      onClick={() => setTarget(id)}
      className="flex items-start gap-2 rounded-md border border-border px-3 py-2 text-left hover:bg-interactive-hover"
    >
      <Icon name={target === id ? 'record-circle' : 'checkbox-blank-circle-fill'} className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0">
        <span className="block typography-ui-label text-foreground">{label}</span>
        <span className="block truncate typography-micro text-muted-foreground">{detail}</span>
      </span>
    </button>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md w-[calc(100vw-2rem)]">
        <DialogHeader>
          <DialogTitle>Start session from issue #{issueNumber}</DialogTitle>
          <DialogDescription>Choose where the new session works. The composer is filled in for you, and nothing is sent.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1" role="radiogroup" aria-label="Session location">
          {choice('current', 'Current checkout', 'Work directly where you are now.')}
          {choice('worktree', 'New worktree', <span className="font-mono" title={branch}>Branch {branch}</span>)}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="button" variant="default" size="sm" onClick={() => onChoose(target)}>
            {target === 'worktree' ? 'Create worktree' : 'Open draft'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
