import React from 'react';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/icon/Icon';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { PierreDiffViewer } from '@/components/views/PierreDiffViewer';
import { useLoaded } from '@/hooks/useLoaded';
import type { CommitFileEntry, GitAPI, GitConflictableResult, GitLogEntry } from '@/lib/api/types';
import { copyWithToast } from '@/lib/copyWithToast';
import { errorMessage } from '@/lib/errorMessage';
import { getLanguageFromExtension } from '@/lib/fileTypes';
import { isIMECompositionEvent } from '@/lib/ime';
import { formatDateTimeForPreference } from '@/lib/timeFormat';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';
import { ConfirmRow } from './ConfirmRow';
import { describeGitChange } from './gitChangeDescriptors';
import type { LanedCommit } from './gitGraph';
import { GitGraphSegment } from './GitGraphSegment';
import type { GitRepository } from './useGitRepository';

const LARGE_DIFF_LINES = 500;

export type CommitOperation = 'cherry-pick' | 'revert' | 'merge' | 'rebase';

interface CommitAction {
  label: string;
  question: string;
  run: (git: GitAPI, directory: string, hash: string) => Promise<GitConflictableResult>;
  /** What conflicts it may stop on belong to. */
  operation?: CommitOperation;
}

const ACTIONS: CommitAction[] = [
  { label: 'Checkout', question: 'Check out this commit as detached HEAD?', run: (git, directory, hash) => git.checkoutCommit(directory, hash) },
  { label: 'Cherry-pick', question: 'Cherry-pick this commit onto the current branch?', run: (git, directory, hash) => git.cherryPick(directory, hash), operation: 'cherry-pick' },
  { label: 'Revert', question: 'Stage a revert of this commit?', run: (git, directory, hash) => git.revertCommit(directory, hash), operation: 'revert' },
  { label: 'Merge into current', question: 'Merge this commit into the current branch?', run: (git, directory, hash) => git.merge(directory, { branch: hash }), operation: 'merge' },
  { label: 'Rebase onto this', question: 'Rebase current branch onto this commit?', run: (git, directory, hash) => git.rebase(directory, { onto: hash }), operation: 'rebase' },
];

const RESETS: CommitAction[] = [
  { label: 'Soft — keep staged', question: 'Soft reset — HEAD moves, staged changes preserved.', run: (git, directory, hash) => git.resetToCommit(directory, hash, 'soft') },
  { label: 'Mixed — unstage changes', question: 'Mixed reset — HEAD moves, changes unstaged.', run: (git, directory, hash) => git.resetToCommit(directory, hash, 'mixed') },
  { label: 'Hard — discard all changes', question: 'Hard reset — HEAD moves, all uncommitted changes permanently discarded.', run: (git, directory, hash) => git.resetToCommit(directory, hash, 'hard', true) },
];

interface CommitProps {
  hash: string;
  repository: GitRepository;
}

const CommitActions: React.FC<CommitProps & {
  onDone: () => void;
  onConflict: (operation: CommitOperation, files: string[]) => void;
}> = ({ hash, repository: { git, directory }, onDone, onConflict }) => {
  const [asked, setAsked] = React.useState<CommitAction | null>(null);
  const [isWorking, setIsWorking] = React.useState(false);
  const [branchName, setBranchName] = React.useState<string | null>(null);

  const run = async ({ run: act, operation }: Pick<CommitAction, 'run' | 'operation'>) => {
    setIsWorking(true);
    try {
      const { conflict, conflictFiles = [] } = await act(git, directory, hash);
      if (conflict && operation) onConflict(operation, conflictFiles);
      else onDone();
    } catch (error) {
      toast.error(errorMessage(error));
    }
    setIsWorking(false);
    setAsked(null);
  };

  const createBranch = () => {
    const name = branchName?.trim();
    if (!name || isWorking) return;
    void run({
      run: async () => {
        const result = await git.createBranch(directory, name, hash);
        toast.success(`Created branch ${name}`);
        return result;
      },
    });
  };

  if (asked) {
    return (
      <div className="border-b border-border/30 py-2">
        <ConfirmRow question={asked.question} isWorking={isWorking} onConfirm={() => void run(asked)} onCancel={() => setAsked(null)} />
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b border-border/30 py-2">
      {ACTIONS.map((action) => (
        <Button key={action.label} variant="outline" size="xs" className="h-6" disabled={isWorking} onClick={() => setAsked(action)}>{action.label}</Button>
      ))}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="xs" className="h-6" disabled={isWorking}>Reset...</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-max">
          {RESETS.map((action) => <DropdownMenuItem key={action.label} onSelect={() => setAsked(action)}>{action.label}</DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu>
      {branchName === null ? (
        <Button variant="outline" size="xs" className="h-6" onClick={() => setBranchName('')}>Create branch here</Button>
      ) : (
        <div className="flex items-center gap-1">
          <input
            autoFocus
            value={branchName}
            onChange={(event) => setBranchName(event.target.value)}
            onKeyDown={(event) => {
              if (isIMECompositionEvent(event)) return;
              if (event.key === 'Enter') createBranch();
              if (event.key !== 'Escape') return;
              // Closes the field, not the dialog around it.
              event.stopPropagation();
              setBranchName(null);
            }}
            placeholder="Branch name"
            className="h-6 w-32 min-w-0 rounded border border-border/60 bg-background px-2 typography-meta"
          />
          <Button variant="outline" size="xs" className="h-6" disabled={!branchName.trim() || isWorking} onClick={createBranch}>
            {isWorking ? <WorkingMark size="sm" className="size-3" /> : null}
            Create
          </Button>
        </div>
      )}
    </div>
  );
};

const LoadFailed: React.FC<{ what: string; error: string; onRetry: () => void }> = ({ what, error, onRetry }) => (
  <div className="flex items-center gap-2 px-3 py-2 typography-meta text-muted-foreground">
    <span className="min-w-0 break-words">{`Failed to load ${what}: ${error}`}</span>
    <Button type="button" variant="outline" size="xs" className="h-6 shrink-0" onClick={onRetry}>Retry</Button>
  </div>
);

const CommitFileDiff: React.FC<CommitProps & { file: CommitFileEntry }> = ({ hash, repository: { git, directory }, file }) => {
  const changedLines = file.insertions + file.deletions;
  const [isWanted, setIsWanted] = React.useState(changedLines <= LARGE_DIFF_LINES);
  const unavailable = file.changeType === 'R' ? 'Renamed file — diff not supported' : file.isBinary ? 'Binary file — no diff available' : null;
  const { data: diff, error, reload } = useLoaded(React.useMemo(() => (
    isWanted && !unavailable ? () => git.getCommitFileDiff(directory, hash, file.path, false) : null
  ), [directory, file.path, git, hash, isWanted, unavailable]));

  if (unavailable) return <p className="px-3 py-2 typography-meta text-muted-foreground">{unavailable}</p>;
  if (!isWanted) {
    return (
      <div className="flex flex-col items-start gap-1 px-3 py-2">
        <p className="typography-ui-label font-semibold text-foreground">{`Large diff (${changedLines} changed lines)`}</p>
        <p className="typography-meta text-muted-foreground">Rendering may be slow. You can still view the diff by clicking below.</p>
        <Button type="button" variant="outline" size="xs" className="h-6" onClick={() => setIsWanted(true)}>Render anyway</Button>
      </div>
    );
  }
  if (error) return <LoadFailed what="diff" error={error} onRetry={reload} />;
  if (!diff) return <p className="px-3 py-2 typography-meta text-muted-foreground">Loading diff...</p>;
  return (
    <PierreDiffViewer
      original={diff.original}
      modified={diff.modified}
      language={getLanguageFromExtension(file.path) || 'text'}
      fileName={file.path}
      renderSideBySide={false}
    />
  );
};

const CommitFile: React.FC<CommitProps & { file: CommitFileEntry }> = ({ file, ...commit }) => {
  const [isOpen, setIsOpen] = React.useState(false);
  const { color, description } = describeGitChange({ path: file.path, index: file.changeType, working_dir: ' ' });
  return (
    <li>
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        aria-expanded={isOpen}
        className={cn('flex w-full items-center gap-2 rounded px-1 text-left typography-micro transition-colors', isOpen ? 'bg-interactive-active/40' : 'hover:bg-interactive-hover/40')}
      >
        <span className="w-3 shrink-0 text-center font-semibold" style={{ color }} title={description}>{file.changeType}</span>
        <span className="min-w-0 truncate text-foreground" title={file.path}>{file.path}</span>
        {file.isBinary ? <span className="shrink-0 text-muted-foreground">Binary</span> : (
          <span className="shrink-0">
            <span className="text-status-success">+{file.insertions}</span>
            <span className="mx-0.5 text-muted-foreground">/</span>
            <span className="text-status-error">-{file.deletions}</span>
          </span>
        )}
        <Icon name={isOpen ? 'arrow-down-s' : 'arrow-right-s'} className="size-3 shrink-0 text-muted-foreground" />
      </button>
      {isOpen ? (
        <div className="mx-2 mb-1 max-h-[400px] overflow-y-auto rounded border border-border/40" data-diff-virtual-root data-diff-virtual-content>
          <CommitFileDiff file={file} {...commit} />
        </div>
      ) : null}
    </li>
  );
};

const CommitFiles: React.FC<CommitProps> = ({ hash, repository }) => {
  const { git, directory } = repository;
  const { data, error, reload } = useLoaded(React.useMemo(() => () => git.getCommitFiles(directory, hash), [directory, git, hash]));
  if (error) return <LoadFailed what="files" error={error} onRetry={reload} />;
  if (!data) {
    return (
      <p className="flex items-center gap-2 py-2 typography-micro text-muted-foreground"><WorkingMark className="size-4" />Loading files...</p>
    );
  }
  if (data.files.length === 0) return <p className="py-2 typography-micro text-muted-foreground">No files</p>;
  return (
    <ul className="space-y-0.5 py-2">
      {data.files.map((file) => <CommitFile key={file.path} hash={hash} repository={repository} file={file} />)}
    </ul>
  );
};

/** The branches and tags at a commit, from git's `HEAD -> main, tag: v1, origin/main`. */
const RefBadges: React.FC<{ refs: string }> = ({ refs }) => {
  const names = refs.split(',').map((name) => name.trim()).filter(Boolean);
  if (names.length === 0) return null;
  return (
    <span className="mb-0.5 flex flex-wrap gap-1">
      {names.map((name) => (
        <span
          key={name}
          className={cn(
            'rounded px-1.5 typography-micro font-medium',
            name.startsWith('HEAD ->') ? 'bg-[var(--chart-1)] text-primary-foreground'
              : name.startsWith('tag: ') ? 'bg-[var(--chart-5)] text-primary-foreground' : 'bg-interactive-hover text-foreground',
          )}
        >
          {name.replace(/^(HEAD ->|tag:) /, '')}
        </span>
      ))}
    </span>
  );
};

interface HistoryCommitRowProps {
  entry: GitLogEntry;
  repository: GitRepository;
  /** In the graph, where the commit is drawn. Its row then offers the commit's actions too. */
  graph?: { laned: LanedCommit; lanes: number };
  onDone: () => void;
  onConflict: (operation: CommitOperation, files: string[]) => void;
}

export const HistoryCommitRow: React.FC<HistoryCommitRowProps> = ({ entry, repository, graph, onDone, onConflict }) => {
  const [isOpen, setIsOpen] = React.useState(false);
  const timeFormat = useUIStore((state) => state.timeFormatPreference);
  const time = new Date(entry.date);
  const date = Number.isNaN(time.getTime()) ? entry.date : formatDateTimeForPreference(time, timeFormat, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });

  return (
    <li>
      <div className={cn('flex items-center pr-2 transition-colors', isOpen && !graph ? 'bg-interactive-active/40' : 'hover:bg-interactive-hover/40')}>
        <button type="button" aria-expanded={isOpen} onClick={() => setIsOpen(!isOpen)} className="flex min-w-0 flex-1 items-start gap-3 px-3 py-2 text-left">
          {graph ? <span className="-my-2 shrink-0 self-stretch"><GitGraphSegment laned={graph.laned} totalLanes={graph.lanes} /></span> : null}
          <span className="block min-w-0 flex-1">
            {graph ? <RefBadges refs={entry.refs} /> : null}
            <span className="line-clamp-1 typography-ui-label font-medium text-foreground">{entry.message}</span>
            <span className="flex items-center gap-1 typography-meta text-muted-foreground">
              <span className="min-w-[3ch] truncate" title={entry.author_name}>{entry.author_name}</span>
              <span className="min-w-0 truncate" title={date}>· {date}</span>
              <span className="shrink-0">· <code className="font-mono">{entry.hash.slice(0, 8)}</code></span>
            </span>
          </span>
        </button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="size-7 shrink-0 p-0 text-muted-foreground"
          aria-label={`Copy hash of ${entry.message}`}
          title="Copy commit hash"
          onClick={() => void copyWithToast(entry.hash, 'commit hash')}
        >
          <Icon name="file-copy" className="size-3.5" />
        </Button>
      </div>
      {isOpen ? (
        <div className="border-t border-border/40 pb-2 pl-8 pr-3">
          {graph ? <CommitActions hash={entry.hash} repository={repository} onDone={onDone} onConflict={onConflict} /> : null}
          <CommitFiles hash={entry.hash} repository={repository} />
        </div>
      ) : null}
    </li>
  );
};
