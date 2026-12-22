import React from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { useDeviceInfo } from '@/lib/device';
import type { GitActions } from './useGitActions';

const MIN_HEIGHT = 38;
const MAX_HEIGHT = 200;

const CommitInput: React.FC<{ value: string; onChange: (value: string) => void; disabled: boolean }> = ({ value, onChange, disabled }) => {
  const { isMobile, hasTouchInput } = useDeviceInfo();
  const ref = React.useRef<HTMLTextAreaElement>(null);

  // As tall as its text, up to a point. Before paint, so it never jumps.
  React.useLayoutEffect(() => {
    const textarea = ref.current;
    if (!textarea) return;
    textarea.style.height = '0';
    textarea.style.height = `${Math.min(Math.max(textarea.scrollHeight, MIN_HEIGHT), MAX_HEIGHT)}px`;
  }, [value]);

  return (
    <textarea
      ref={ref}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      placeholder="Commit message"
      rows={1}
      disabled={disabled}
      autoCorrect={hasTouchInput ? 'on' : 'off'}
      autoCapitalize={hasTouchInput ? 'sentences' : 'off'}
      spellCheck={isMobile}
      className="w-full resize-none rounded-lg border border-border/60 bg-surface-elevated px-3 py-2 typography-ui-label text-foreground outline-none transition-[border-color,box-shadow] duration-150 placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-[var(--interactive-focus-ring)] disabled:opacity-50"
    />
  );
};

interface CommitSectionProps {
  stagedCount: number;
  actions: GitActions;
  /** Files are still being staged or unstaged. */
  isMoving?: boolean;
}

export const CommitSection: React.FC<CommitSectionProps> = ({ stagedCount, actions, isMoving = false }) => {
  const { commitAction, commitMessage, setCommitMessage, commit } = actions;
  const { isMobile } = useDeviceInfo();
  const canCommit = commitMessage.trim() !== '' && stagedCount > 0 && commitAction === null && !isMoving;

  return (
    <section>
      <div className="flex w-full items-baseline gap-2 pb-1 pt-2">
        <h3 className="typography-ui-header font-semibold text-foreground">Commit</h3>
        {stagedCount === 0 ? (
          <span className="min-w-0 truncate typography-meta text-muted-foreground">Stage files to enable commit.</span>
        ) : null}
      </div>
      <div className="flex flex-col gap-3 pb-3 pt-1">
        <CommitInput value={commitMessage} onChange={setCommitMessage} disabled={commitAction !== null} />
        <div className="@container/commit-actions flex min-w-0 items-center justify-end gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => void commit(false)}
            disabled={!canCommit}
            className="commit-actions__btn whitespace-nowrap"
            aria-label="Commit"
          >
            {commitAction === 'commit' ? <WorkingMark className="size-4" /> : <Icon name="git-commit" className="size-4" />}
            <span className="commit-actions__label">{commitAction === 'commit' ? 'Committing...' : 'Commit'}</span>
          </Button>
          <Button
            size="sm"
            variant="solid"
            onClick={() => void commit(true)}
            disabled={!canCommit}
            className={isMobile ? 'size-7 p-0' : 'commit-actions__btn'}
            aria-label="Commit and sync"
          >
            {commitAction === 'commitAndPush' ? <WorkingMark className="size-4" /> : <Icon name="arrow-up" className="size-3.5" />}
            {isMobile ? null : (
              <span className="commit-actions__label commit-actions__label--push">
                {commitAction === 'commitAndPush' ? 'Syncing...' : 'Commit & sync'}
              </span>
            )}
          </Button>
        </div>
      </div>
    </section>
  );
};
