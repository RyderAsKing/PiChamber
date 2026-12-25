import React from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { warmDiffWorkers } from '@/contexts/DiffWorkerProvider';
import { useFireworksCelebration } from '@/contexts/FireworksContext';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { DiffView } from '@/lib/lazyViews';
import { useGitStore } from '@/stores/useGitStore';
import type { DiffHeaderControlsState } from './DiffView';
import type { DiffScope } from './diff/diffTypes';
import { BranchUpdate, type GitConflict } from './git/BranchUpdate';
import { CommitSection } from './git/CommitSection';
import { GitEmptyState } from './git/GitEmptyState';
import { GitHistoryDialog } from './git/GitHistoryDialog';
import { GitPrSection } from './git/GitPrSection';
import { GitUnifiedHeader, type GitDialog } from './git/GitUnifiedHeader';
import { MobileGitChrome, MobileGitWithoutFolder } from './git/MobileGitChrome';
import { StashesDialog } from './git/StashesDialog';
import { useGitActions } from './git/useGitActions';
import { useGitRepository, type GitRepository } from './git/useGitRepository';

interface GitViewProps {
  isActive: boolean;
  chrome?: 'desktop' | 'mobile';
  /** The file a phone opens on, instead of the list. */
  initialDiffPath?: string | null;
  initialDiffStaged?: boolean;
  /** The host's own header, which then holds the panel's header row. */
  gitHeaderSlot?: HTMLDivElement | null;
  /** Show only this file's diff (repo-relative path), when it has changes in the scope. */
  onlyFilePath?: string | null;
}

/** Everything here belongs to one folder, so another folder starts a panel of its own. */
export const GitView: React.FC<GitViewProps> = ({ chrome = 'desktop', ...props }) => {
  const directory = useEffectiveDirectory();
  React.useEffect(warmDiffWorkers, []);
  if (chrome === 'mobile') return directory ? <MobileGit key={directory} directory={directory} {...props} /> : <MobileGitWithoutFolder />;
  if (directory) return <DesktopGit key={directory} directory={directory} {...props} />;
  return <Centered>Select a session or directory to view Git status</Centered>;
};

const Centered: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="flex h-full items-center justify-center gap-2 px-4 text-center typography-ui-label text-muted-foreground">{children}</div>
);

type FolderProps = Omit<GitViewProps, 'chrome'> & { directory: string };

const MobileGit: React.FC<FolderProps> = ({ directory, isActive, initialDiffPath, initialDiffStaged = false }) => {
  const repository = useGitRepository(directory, isActive);
  const actions = useGitActions(repository);
  return <MobileGitChrome repository={repository} actions={actions} initialFile={initialDiffPath ? { path: initialDiffPath, staged: initialDiffStaged } : null} />;
};

const FILES_READ_AHEAD = 20;
const STAGED_READ_AHEAD = 40;

/** Reads the diffs most likely to be opened next, once the list has settled. */
const useReadAhead = ({ git, directory, files, staged }: GitRepository) => {
  React.useEffect(() => {
    if (files.length === 0) return;
    const paths = new Set([...staged, ...files.slice(0, FILES_READ_AHEAD)].map((file) => file.path));
    const wait = setTimeout(() => {
      void useGitStore.getState().prefetchDiffs(directory, git, [...paths], { maxFiles: STAGED_READ_AHEAD });
    }, 120);
    return () => clearTimeout(wait);
  }, [directory, files, git, staged]);
};

const DesktopGit: React.FC<FolderProps> = ({ directory, isActive, gitHeaderSlot = null, onlyFilePath = null }) => {
  const repository = useGitRepository(directory, isActive);
  const { isGitRepo, status, statusError, files, staged, branchBase, currentBranch, refresh } = repository;
  const { triggerFireworks } = useFireworksCelebration();
  const actions = useGitActions(repository, triggerFireworks);
  useReadAhead(repository);

  const [dialog, setDialog] = React.useState<GitDialog | null>(null);
  const [conflict, setConflict] = React.useState<GitConflict | null>(null);
  const [diff, setDiff] = React.useState<DiffHeaderControlsState | null>(null);
  const closeDialog = () => setDialog(null);

  // Each time there is something to commit, or no longer, the scope starts where the work is.
  const isDirty = files.length > 0;
  const [diffScope, setDiffScope] = React.useState<DiffScope>(isDirty ? 'all' : 'branch');
  const [wasDirty, setWasDirty] = React.useState(isDirty);
  if (wasDirty !== isDirty) {
    setWasDirty(isDirty);
    setDiffScope(isDirty ? 'all' : 'branch');
  }

  if (isGitRepo === false) {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden">
        <React.Suspense fallback={null}>
          <DiffView diffScope="turn" toolbarSlot={gitHeaderSlot} />
        </React.Suspense>
      </div>
    );
  }
  if (!status && statusError) {
    return (
      <Centered>
        <div className="flex max-w-sm flex-col items-center gap-2">
          <p className="text-foreground">Failed to load repository</p>
          <p className="typography-meta break-words">{statusError}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void refresh()}>Retry</Button>
        </div>
      </Centered>
    );
  }
  if (!isGitRepo || !status) return <Centered><WorkingMark className="size-4" />Checking repository...</Centered>;

  const header = <GitUnifiedHeader repository={repository} actions={actions} diffScope={diffScope} onDiffScopeChange={setDiffScope} onOpen={setDialog} diff={diff} />;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {gitHeaderSlot
        ? createPortal(<div className="flex min-w-0 flex-1 items-center gap-1">{header}</div>, gitHeaderSlot)
        : <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border px-2">{header}</div>}
      <GitPrSection directory={directory} branch={status.current ?? null} hasUpstream={status.tracking != null} />
      <BranchUpdate repository={repository} isOpen={dialog === 'update'} onClose={closeDialog} conflict={conflict} onConflict={setConflict} />
      {isDirty || branchBase || diffScope === 'turn' ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <React.Suspense fallback={null}>
            <DiffView
              diffScope={diffScope}
              onDiffScopeChange={setDiffScope}
              branchBase={branchBase}
              branchHead={branchBase ? currentBranch : null}
              showOpenInEditorAction
              hideToolbar
              onlyFilePath={onlyFilePath}
              onHeaderControlsStateChange={setDiff}
            />
          </React.Suspense>
        </div>
      ) : (
        <div className="min-h-0 flex-1"><GitEmptyState onOpenStashes={() => setDialog('stashes')} /></div>
      )}
      {isDirty ? (
        <div className="shrink-0 px-4 pb-4 pt-2">
          <CommitSection stagedCount={staged.length} actions={actions} />
        </div>
      ) : null}
      <GitHistoryDialog mode={dialog === 'history' || dialog === 'graph' ? dialog : null} repository={repository} onClose={closeDialog} onConflict={setConflict} />
      <StashesDialog open={dialog === 'stashes'} repository={repository} onClose={closeDialog} />
    </div>
  );
};
