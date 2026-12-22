import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui';
import type { GitHubAPI } from '@/lib/api/types';
import { onSubmitChord } from '@/lib/submitChord';
import { updatePendingReview, usePendingReview } from '@/stores/github/useGitHubPendingReviewStore';
import { useGitHubPullRequestsStore } from '@/stores/useGitHubPullRequestsStore';
import { gitHubErrorText } from '../GitHubDetailParts';
import type { ViewerAccess } from '../githubPermissions';
import { allowedReviewVerdicts, type PullReviewVerdict } from './pullLogic';

const VERDICTS: Record<PullReviewVerdict, { label: string; done: string }> = {
  comment: { label: 'Comment', done: 'Review submitted' },
  approve: { label: 'Approve', done: 'Pull request approved' },
  'request-changes': { label: 'Request changes', done: 'Changes requested' },
};

/**
 * The review button and what it opens: a summary, a verdict, and the line
 * comments written on the diffs, sent to GitHub together. Not shown to someone
 * who may not review.
 */
export const PullReviewControl: React.FC<{
  directory: string;
  repo: string;
  number: number;
  github: GitHubAPI;
  access: ViewerAccess;
}> = ({ directory, repo, number, github, access }) => {
  const comments = usePendingReview(repo, number, 'comments');
  const summary = usePendingReview(repo, number, 'summary');
  const chosen = usePendingReview(repo, number, 'verdict');
  const [isOpen, setIsOpen] = React.useState(false);
  const [isBusy, setIsBusy] = React.useState(false);
  const summaryRef = React.useRef<HTMLTextAreaElement>(null);

  const verdicts = allowedReviewVerdicts(access);
  if (verdicts.length === 0) return null;
  const verdict = verdicts.includes(chosen) ? chosen : verdicts[0];
  const count = comments.length;
  const countLabel = `${count} ${count === 1 ? 'line comment' : 'line comments'}`;
  const isReady = verdict === 'approve' || count > 0 || summary.trim() !== '';

  const submit = async () => {
    if (isBusy || !isReady) return;
    setIsBusy(true);
    const result = await useGitHubPullRequestsStore.getState().submitReview(directory, repo, number, {
      event: verdict,
      body: summary.trim() ? summary : undefined,
      comments: comments.map(({ path, body, line, side }) => ({ path, body, line, side })),
    }, github);
    setIsBusy(false);
    // A review GitHub refused stays as it was written.
    if (!result.ok) return void toast.error(gitHubErrorText(result, 'Failed to submit review'));
    // Comments added while it was being sent are not part of it.
    updatePendingReview(repo, number, (now) => ({
      comments: now.comments.filter((comment) => !comments.includes(comment)),
      summary: now.summary === summary ? '' : now.summary,
    }));
    toast.success(VERDICTS[verdict].done);
    setIsOpen(false);
  };

  return (
    <Popover.Root open={isOpen} onOpenChange={setIsOpen}>
      <Popover.Trigger
        render={(
          <Button
            type="button"
            variant={count > 0 ? 'default' : 'outline'}
            size="xs"
            className="shrink-0"
            aria-label={count > 0 ? `Review pull request, ${countLabel} pending` : 'Review pull request'}
            title={count > 0 || summary.trim() ? 'Finish your review' : 'Approve, request changes, or comment with a review'}
          />
        )}
      >
        <Icon name="file-check" className="size-3.5" />
        {count > 0 ? `Review · ${count}` : 'Review'}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="z-50" side="top" align="end" sideOffset={8} collisionPadding={8}>
          <Popover.Popup
            aria-label="Review pull request"
            initialFocus={summaryRef}
            className="w-[min(24rem,calc(100vw-2rem))] rounded-lg border border-border/60 bg-[var(--surface-elevated)] p-3 shadow-lg"
          >
            <div className="mb-2 flex items-center gap-1">
              <p className="min-w-0 flex-1 truncate typography-ui-label text-foreground">
                {count > 0 ? `Review · ${countLabel}` : 'Review pull request'}
              </p>
              {count > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Discard pending line comments"
                  title="Discard pending line comments"
                  disabled={isBusy}
                  onClick={() => updatePendingReview(repo, number, { comments: [] })}
                  className="size-6"
                >
                  <Icon name="delete-bin" className="size-3.5" />
                </Button>
              ) : null}
              <Button type="button" variant="ghost" size="icon" aria-label="Close review" onClick={() => setIsOpen(false)} className="size-6">
                <Icon name="close" className="size-3.5" />
              </Button>
            </div>
            <Textarea
              ref={summaryRef}
              rows={3}
              value={summary}
              placeholder="Summarize your review (optional)"
              aria-label="Review summary"
              disabled={isBusy}
              onChange={(event) => updatePendingReview(repo, number, { summary: event.target.value })}
              onKeyDown={(event) => onSubmitChord(event, () => void submit())}
            />
            <div className="mt-2 flex items-center justify-between gap-2">
              <select
                value={verdict}
                disabled={isBusy}
                onChange={(event) => updatePendingReview(repo, number, { verdict: event.target.value as PullReviewVerdict })}
                aria-label="Review verdict"
                className="h-7 max-w-40 truncate rounded-md border border-border bg-[var(--surface-elevated)] px-1.5 typography-micro text-foreground"
              >
                {verdicts.map((option) => <option key={option} value={option}>{VERDICTS[option].label}</option>)}
              </select>
              <Button type="button" size="xs" disabled={isBusy || !isReady} title={isReady ? undefined : 'Add a summary or a line comment first'} onClick={() => void submit()}>
                {isBusy ? 'Submitting…' : 'Submit review'}
              </Button>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
};
