import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import type { GitStatus, GitWorktree } from '@/lib/api/types';
import { normalizePath } from '@/lib/pathNormalization';
import { useWorktreeStore } from '@/stores/useWorktreeStore';
import { useBusyDirectories } from './hooks/useBusyDirectories';
import { useLastRequest } from '@/hooks/useLastRequest';
import { worktreeLabel } from './sidebarSections';
import type { SidebarProject } from './types';
import { errorMessage } from '@/lib/errorMessage';

export interface WorktreeCloseRequest {
  project: SidebarProject;
  worktree: GitWorktree;
}

const Warning: React.FC<{ tone?: 'warning' | 'error'; text: string; children?: React.ReactNode }> = ({ tone = 'warning', text, children }) => (
  <div
    role="alert"
    className="space-y-3 rounded-lg border p-3"
    style={{ borderColor: `var(--status-${tone}-border)`, backgroundColor: `var(--status-${tone}-background)` }}
  >
    <div className="flex items-start gap-2">
      <Icon name="error-warning" className="mt-0.5 size-4 shrink-0" style={{ color: `var(--status-${tone})` }} />
      <p className="typography-ui-label text-foreground">{text}</p>
    </div>
    {children}
  </div>
);

const Understood: React.FC<{ label: string; text: string; checked: boolean; onChange: (checked: boolean) => void }> = ({ label, text, checked, onChange }) => (
  <label className="flex items-start gap-2 pl-6 typography-ui-label text-foreground">
    <Checkbox checked={checked} onChange={onChange} ariaLabel={label} className="mt-0.5" />
    <span>{text}</span>
  </label>
);

interface FormProps {
  request: WorktreeCloseRequest;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onCancel: () => void;
  onClosed: (request: WorktreeCloseRequest) => void;
}

const WorktreeCloseForm: React.FC<FormProps> = ({ request, busy, setBusy, onCancel, onClosed }) => {
  const { git } = useRuntimeAPIs();
  const { project, worktree } = request;
  const [status, setStatus] = React.useState<GitStatus | 'failed' | null>(null);
  const [changesMayGo, setChangesMayGo] = React.useState(false);
  const [commitsMayGo, setCommitsMayGo] = React.useState(false);
  const isWorking = useBusyDirectories()(worktree.path);

  React.useEffect(() => {
    let current = true;
    git.getGitStatus(worktree.path)
      .then((next) => { if (current) setStatus(typeof next?.isClean === 'boolean' ? next : 'failed'); })
      .catch(() => { if (current) setStatus('failed'); });
    return () => { current = false; };
  }, [git, worktree.path]);

  const known = status === 'failed' ? null : status;
  const isDirty = known?.isClean === false;
  const unpushed = known?.ahead ?? 0;
  const losesCommits = unpushed > 0 && !worktree.branch;
  const canClose = known !== null && !isWorking && !busy && (!isDirty || changesMayGo) && (!losesCommits || commitsMayGo);
  const branchNote = worktree.branch ? 'The local branch will be kept.' : 'No local branch will be deleted.';

  const close = async () => {
    setBusy(true);
    try {
      const result = await git.deleteGitWorktree?.(project.normalizedPath, { directory: worktree.path, force: isDirty });
      if (!result?.success) throw new Error('Git worktree removal was not confirmed by the server.');
      const refresh = () => useWorktreeStore.getState().refreshProject(project.normalizedPath, git, { force: true });
      let listed = await refresh();
      // A read that was already on its way may still list the worktree.
      if (listed?.some((entry) => normalizePath(entry.path) === normalizePath(worktree.path))) listed = await refresh();
      if (listed) toast.success('Worktree closed.');
      else toast.warning('Worktree closed, but the sidebar could not be refreshed.');
      onClosed(request);
    } catch (error) {
      toast.error('Failed to close worktree.', { description: errorMessage(error, 'Try again.') });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Close worktree?</DialogTitle>
        <DialogDescription>{`Closing "${worktreeLabel(worktree)}" removes its worktree directory. ${branchNote}`}</DialogDescription>
      </DialogHeader>
      {status === null ? (
        <p className="typography-ui-label text-muted-foreground" aria-live="polite">Checking worktree status…</p>
      ) : null}
      {status === 'failed' ? <Warning tone="error" text="Unable to check this worktree's status. Refresh and try again." /> : null}
      {isWorking ? <Warning text="Stop the active session before closing this worktree." /> : null}
      {isDirty ? (
        <Warning text="This worktree has uncommitted changes. They will be permanently removed.">
          <Understood
            label="Confirm removal of uncommitted changes"
            text="I understand that the uncommitted changes will be lost."
            checked={changesMayGo}
            onChange={setChangesMayGo}
          />
        </Warning>
      ) : null}
      {unpushed > 0 ? (
        <p className="typography-ui-label text-muted-foreground">
          {`This worktree has ${unpushed} unpushed ${unpushed === 1 ? 'commit' : 'commits'}. ${branchNote}`}
        </p>
      ) : null}
      {losesCommits ? (
        <Warning text="Because this worktree is detached, its unpushed commits may be lost.">
          <Understood
            label="Confirm removal of unpushed detached commits"
            text="I understand that the unpushed commits may be lost."
            checked={commitsMayGo}
            onChange={setCommitsMayGo}
          />
        </Warning>
      ) : null}
      <DialogFooter className="sm:justify-end">
        <Button variant="outline" size="sm" onClick={onCancel} disabled={busy}>Cancel</Button>
        <Button variant="destructive" size="sm" onClick={() => void close()} disabled={!canClose}>
          {busy ? 'Closing…' : 'Close worktree'}
        </Button>
      </DialogFooter>
    </>
  );
};

/** Removes a linked worktree, after naming what would be lost with it. */
export const WorktreeCloseDialog: React.FC<{
  request: WorktreeCloseRequest | null;
  onCancel: () => void;
  onClosed: (request: WorktreeCloseRequest) => void;
}> = ({ request, onCancel, onClosed }) => {
  const [busy, setBusy] = React.useState(false);
  const shown = useLastRequest(request);
  return (
    <Dialog open={request !== null} onOpenChange={(open) => { if (!open && !busy) onCancel(); }}>
      <DialogContent showCloseButton={false} className="max-w-md gap-5">
        {shown ? <WorktreeCloseForm request={shown} busy={busy} setBusy={setBusy} onCancel={onCancel} onClosed={onClosed} /> : null}
      </DialogContent>
    </Dialog>
  );
};
