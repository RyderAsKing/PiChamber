import type { GitHubCheckRun, GitHubChecksResult, GitHubPullRequestAction, GitHubPullRequestDetail } from '@/lib/api/types';
import { gate, gateComment, needsPush, needsPushOrAuthor, titleError, type ActionGate, type ViewerAccess } from '../githubPermissions';

const outcomeOf = (word: string | null | undefined): 'failed' | 'passed' | 'pending' => {
  const said = (word ?? '').toLowerCase();
  if (/fail|error|cancel|^timed_out$|^action_required$/.test(said)) return 'failed';
  return /success|^neutral$|^skipped$/.test(said) ? 'passed' : 'pending';
};

const runOutcome = (run: GitHubCheckRun) => outcomeOf(run.conclusion ?? run.state ?? run.status);

/** Failed, cancelled, timed out, or waiting for someone to act. */
export const isFailedCheckRun = (run: GitHubCheckRun): boolean => runOutcome(run) === 'failed';

/** `2 failing · 1 pending · 5 passed`, over check runs and commit statuses. */
export const countChecks = ({ runs, statuses }: GitHubChecksResult) => {
  const count = { failed: 0, pending: 0, passed: 0 };
  for (const outcome of [...runs.map(runOutcome), ...statuses.map(({ state }) => outcomeOf(state))]) count[outcome] += 1;
  return { ...count, text: `${count.failed} failing · ${count.pending} pending · ${count.passed} passed` };
};

export type PullMergeMethodId = 'merge' | 'squash' | 'rebase';

export const PULL_MERGE_METHODS: Array<{ id: PullMergeMethodId; label: string; description: string }> = [
  { id: 'merge', label: 'Merge commit', description: 'Add all commits with a merge commit' },
  { id: 'squash', label: 'Squash and merge', description: 'Combine commits into one commit' },
  { id: 'rebase', label: 'Rebase and merge', description: 'Replay commits onto the base branch' },
];

/** What each action asks before it runs, and says once it has. */
export const PULL_ACTION_COPY: Record<GitHubPullRequestAction, {
  title: string;
  detail: (head: string, base: string) => string;
  confirm: string;
  progress: string;
  done: string;
}> = {
  merge: {
    title: 'Merge this pull request?',
    detail: (head, base) => `Every commit from “${head}” will be added to “${base}” with a merge commit.`,
    confirm: 'Merge pull request',
    progress: 'Merging…',
    done: 'Pull request merged',
  },
  squash: {
    title: 'Squash and merge?',
    detail: (head, base) => `The commits from “${head}” will be combined into one commit on “${base}”.`,
    confirm: 'Squash and merge',
    progress: 'Merging…',
    done: 'Pull request merged',
  },
  rebase: {
    title: 'Rebase and merge?',
    detail: (head, base) => `The commits from “${head}” will be replayed onto “${base}” without a merge commit.`,
    confirm: 'Rebase and merge',
    progress: 'Merging…',
    done: 'Pull request merged',
  },
  draft: {
    title: 'Convert to draft?',
    detail: () => 'Reviewers will see that this pull request is not ready to merge.',
    confirm: 'Convert to draft',
    progress: 'Converting…',
    done: 'Converted to draft',
  },
  ready: {
    title: 'Mark as ready for review?',
    detail: () => 'Reviewers will be asked to review this pull request.',
    confirm: 'Ready for review',
    progress: 'Updating…',
    done: 'Marked as ready for review',
  },
  close: {
    title: 'Close this pull request?',
    detail: () => 'The pull request will close without merging. You can reopen it later.',
    confirm: 'Close pull request',
    progress: 'Closing…',
    done: 'Pull request closed',
  },
  reopen: {
    title: 'Reopen this pull request?',
    detail: () => 'The pull request will return to its previous open state.',
    confirm: 'Reopen pull request',
    progress: 'Reopening…',
    done: 'Pull request reopened',
  },
  'update-branch': {
    title: 'Update this branch?',
    detail: (head, base) => `This brings “${head}” up to date with “${base}”. History may be rewritten.`,
    confirm: 'Update branch',
    progress: 'Updating…',
    done: 'Branch update requested',
  },
};

/** What the pull request's own state rules out comes before what the viewer may not do. */
export const gatePullAction = (
  action: GitHubPullRequestAction,
  pr: Pick<GitHubPullRequestDetail, 'state' | 'draft' | 'mergeable' | 'mergeableState'> | null,
  access?: ViewerAccess,
): ActionGate => {
  if (!pr) return gate('Pull request is still loading');
  const { draft, mergeableState } = pr;
  const isClosed = pr.state !== 'open';
  const isMerged = pr.state === 'merged' && 'Already merged';
  switch (action) {
    case 'ready':
      return gate(isClosed && 'Pull request is not open', !draft && 'Already ready for review', needsPush(access, 'mark ready'));
    case 'draft':
      return gate(isClosed && 'Pull request is not open', draft && 'Already a draft', needsPush(access, 'convert to draft'));
    case 'close':
      return gate(isMerged, isClosed && 'Already closed', needsPushOrAuthor(access, 'close'));
    case 'reopen':
      return gate(!isClosed && 'Already open', isMerged, needsPushOrAuthor(access, 'reopen'));
    case 'update-branch':
      return gate(isClosed && 'Pull request is not open', needsPush(access, 'update the branch'));
    default:
      return gate(
        isMerged,
        isClosed && 'Pull request is closed',
        draft && 'Marked as draft',
        (pr.mergeable === false || mergeableState === 'dirty') && 'Has merge conflicts',
        mergeableState === 'blocked' && 'Blocked by required checks',
        needsPush(access, 'merge'),
      );
  }
};

export type PullReviewVerdict = 'comment' | 'approve' | 'request-changes';

/** GitHub refuses a verdict on one's own pull request, so authors are only offered a comment. */
export const allowedReviewVerdicts = (access?: ViewerAccess): PullReviewVerdict[] => {
  if (!gateComment(access).allowed) return [];
  return access?.isAuthor && !access.permissionFallback ? ['comment'] : ['comment', 'approve', 'request-changes'];
};

export type CreatePullRequestErrors = { title?: string; head?: string; base?: string };

export const createPullRequestErrors = ({ title, head, base }: { title: string; head: string; base: string }): CreatePullRequestErrors => ({
  title: titleError(title, 256),
  head: head.trim() ? undefined : 'Select a head branch',
  base: !base.trim() ? 'Select a base branch' : base.trim() === head.trim() ? 'Base and head must differ' : undefined,
});
