import React from 'react';
import { FileTypeIcon } from '@/components/icons/FileTypeIcon';
import { Icon } from '@/components/icon/Icon';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { describeGitChange } from './gitChangeDescriptors';
import type { GitStatusFile } from './gitStatusPredicates';

/** Stages or unstages what its row stands for. */
export const MoveButton: React.FC<{ label: string; symbol: '+' | '-'; onClick: () => void }> = ({ label, symbol, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    className="flex size-5 shrink-0 items-center justify-center rounded typography-micro font-semibold text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--interactive-focus-ring)]"
    aria-label={label}
    title={label}
  >
    {symbol}
  </button>
);

interface ChangeRowProps {
  file: GitStatusFile;
  /** The row sits under its folder, so only the file's name is needed. */
  isInTree: boolean;
  stats: { insertions: number; deletions: number } | undefined;
  moveButton: React.ReactNode;
  onViewDiff: () => void;
  /** Not given for a file whose changes cannot be reverted here. */
  onRevert?: () => void;
  isReverting: boolean;
}

export const ChangeRow: React.FC<ChangeRowProps> = ({ file, isInTree, stats, moveButton, onViewDiff, onRevert, isReverting }) => {
  const { code, color, description } = describeGitChange(file);
  const slash = file.path.lastIndexOf('/');
  return (
    <div className="flex items-center gap-2 py-1.5 pr-2">
      {isInTree ? null : moveButton}
      <button
        type="button"
        onClick={onViewDiff}
        title={file.path}
        className="flex min-w-0 flex-1 items-center gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--interactive-focus-ring)]"
      >
        <span className="w-4 text-center typography-micro font-semibold uppercase" style={{ color }} title={description} aria-label={description}>
          {code}
        </span>
        <FileTypeIcon filePath={file.path} className="size-3.5 shrink-0" />
        <span className="flex min-w-0 flex-1 items-baseline overflow-hidden typography-ui-label text-foreground">
          {slash === -1 || isInTree ? null : (
            <>
              {/* A long folder loses its start, not its end. */}
              <span className="min-w-0 truncate text-muted-foreground" style={{ direction: 'rtl', textAlign: 'left', unicodeBidi: 'plaintext' }}>
                {file.path.slice(0, slash)}
              </span>
              <span className="text-muted-foreground">/</span>
            </>
          )}
          <span className={slash === -1 || isInTree ? 'truncate' : 'shrink-0'}>{file.path.slice(slash + 1)}</span>
        </span>
        <span className="shrink-0 typography-micro">
          <span className="text-status-success">+{stats?.insertions ?? 0}</span>
          <span className="mx-0.5 text-muted-foreground">/</span>
          <span className="text-status-error">-{stats?.deletions ?? 0}</span>
        </span>
      </button>
      {onRevert ? (
        <button
          type="button"
          onClick={onRevert}
          disabled={isReverting}
          className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--interactive-focus-ring)] disabled:cursor-not-allowed disabled:opacity-50"
          aria-label={`Revert changes in ${file.path}`}
        >
          {isReverting ? <WorkingMark size="sm" className="size-3.5" /> : <Icon name="arrow-go-back" className="size-3.5" />}
        </button>
      ) : null}
      {isInTree ? moveButton : null}
    </div>
  );
};
