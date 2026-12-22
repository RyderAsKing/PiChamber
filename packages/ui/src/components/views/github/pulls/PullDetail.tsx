import React from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import type { GitHubAPI, GitHubPullRequestAction, GitHubPullRequestDetail, GitHubReviewThread } from '@/lib/api/types';
import { openExternalUrl } from '@/lib/url';
import { usePendingReview } from '@/stores/github/useGitHubPendingReviewStore';
import {
  findPullSeed,
  readMergeMethod,
  useGitHubPullRequestsStore,
  usePullChecksEntry,
  usePullCommentsEntry,
  usePullDetailEntry,
  usePullFilesEntry,
} from '@/stores/useGitHubPullRequestsStore';
import { useGitStore } from '@/stores/useGitStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { GitHubChecksGlyph, GitHubDiffStat, GitHubMetaRow } from '../GitHubDetailScaffold';
import {
  GitHubActionButton,
  GitHubCommentComposer,
  GitHubComments,
  GitHubConfirmButton,
  GitHubDescription,
  GitHubDetailPage,
  GitHubLabels,
  GitHubMoreMenu,
  GitHubPeople,
  GitHubSplitAction,
  GitHubTitleEditor,
  gitHubErrorText,
} from '../GitHubDetailParts';
import { refreshWorktreeTopology } from '../agent/refreshWorktreeTopology';
import { gate, gateComment, needsPushOrAuthor, viewerAccess } from '../githubPermissions';
import { PullChecksTab } from './PullChecksTab';
import { PullReviewControl } from './PullComposer';
import { PullFilesTab } from './PullFilesTab';
import {
  PULL_ACTION_COPY,
  PULL_MERGE_METHODS,
  gatePullAction,
} from './pullLogic';
import { useSendGitHubContextToComposer } from './useSendGitHubContextToComposer';

const NO_THREADS: GitHubReviewThread[] = [];

const CHECKOUT_HERE = {
  title: 'Check out this branch here?',
  detail: "This switches your current checkout to the pull request's branch.",
  confirm: 'Check out here',
  progress: 'Checking out…',
};

/** What GitHub says about an open pull request's branch that the reader should know. */
const BRANCH_PROBLEMS = {
  behind: {
    tone: 'warning',
    icon: 'error-warning',
    title: 'This branch is out of date with',
    detail: 'Merge the latest changes from the base branch into this branch.',
  },
  dirty: {
    tone: 'error',
    icon: 'alert',
    title: 'This branch has conflicts with',
    detail: 'Resolve conflicts locally or on GitHub before merging.',
  },
} as const;

/** What stops the branch from merging, with the way out. The colour marks only the icon. */
const BranchStatusStrip: React.FC<{ pr: GitHubPullRequestDetail; updateButton: React.ReactNode }> = ({ pr, updateButton }) => {
  const state = pr.mergeableState;
  if (pr.state !== 'open' || (state !== 'behind' && state !== 'dirty')) return null;
  const { tone, icon, title, detail } = BRANCH_PROBLEMS[state];
  return (
    <div
      className="mx-3 mb-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-md border px-2.5 py-2 text-foreground"
      style={{ borderColor: `var(--status-${tone}-border)`, backgroundColor: `var(--status-${tone}-background)` }}
      role="status"
    >
      <Icon name={icon} className="size-4 shrink-0" style={{ color: `var(--status-${tone})` }} aria-hidden="true" />
      <p className="min-w-0 flex-1 basis-48">
        <span className="typography-ui-label font-medium">{title} <code className="font-mono">{pr.base}</code></span>
        <span className="block typography-micro text-muted-foreground">{detail}</span>
      </p>
      {state === 'behind' ? updateButton : (
        <GitHubActionButton icon="external-link" label="Resolve on GitHub" onClick={() => void openExternalUrl(pr.url)} />
      )}
    </div>
  );
};

/**
 * One pull request: summary with description and comments, its files with
 * review, and its checks. Each part reads on its own, so one that fails says so
 * and leaves the rest. Actions the viewer may not take are disabled and say why.
 */
export const PullDetail: React.FC<{
  directory: string;
  repo: string;
  number: number;
  github: GitHubAPI;
  /** Phones leave out the Code tab, so the review button moves to the comments. */
  hideFilesTab: boolean;
}> = ({ directory, repo, number, github, hideFilesTab }) => {
  const store = useGitHubPullRequestsStore.getState;
  const entry = usePullDetailEntry(repo, number);
  const comments = usePullCommentsEntry(repo, number);
  const files = usePullFilesEntry(repo, number);
  const checks = usePullChecksEntry(repo, number)?.data?.summary ?? null;
  const acting = useGitHubPullRequestsStore((state) => state.actingActions[`${repo}#${number}`] ?? false);
  const pendingReviewCount = usePendingReview(repo, number, 'comments').length;
  const gitApi = useRuntimeAPIs().git;
  const { send, isSending } = useSendGitHubContextToComposer({ directory, repo, number, github });
  const [tab, setTab] = React.useState('summary');
  const [mergeChoice, setMergeChoice] = React.useState(() => readMergeMethod(repo) ?? 'merge');
  const [editingTitle, setEditingTitle] = React.useState(false);
  const [checkingOut, setCheckingOut] = React.useState(false);
  const [checkedOut, setCheckedOut] = React.useState<{ path: string | null; branch: string } | null>(null);

  React.useEffect(() => {
    void store().ensureDetail(directory, repo, number, github);
    void store().ensureComments(directory, repo, number, github);
    void store().ensureChecks(directory, repo, number, github);
    if (!hideFilesTab) void store().ensureFiles(directory, repo, number, github);
  }, [store, directory, repo, number, github, hideFilesTab]);

  const detail = entry?.data?.detail ?? null;
  const pr = detail?.pr ?? null;
  const item = pr ?? findPullSeed(repo, number);
  const access = React.useMemo(() => viewerAccess(detail, detail?.pr?.author?.login), [detail]);
  const editGate = gate(needsPushOrAuthor(access, 'edit'));
  const filesCount = files?.data?.files.length ?? item?.changedFiles ?? null;

  const refresh = () => void store().refreshDetail(directory, repo, number, github);
  const perform = (action: GitHubPullRequestAction) => store().performAction(directory, repo, number, action, github);
  const update = (patch: { title?: string; body?: string }) => store().updateTitleBody(directory, repo, number, patch, github);

  const actionButton = (
    action: GitHubPullRequestAction,
    icon: React.ComponentProps<typeof GitHubConfirmButton>['icon'],
    label: string,
    look: { destructive?: boolean; variant?: 'default' } = {},
  ) => (
    <GitHubConfirmButton
      icon={icon}
      label={label}
      copy={{ ...PULL_ACTION_COPY[action], detail: PULL_ACTION_COPY[action].detail(item?.head ?? '', item?.base ?? '') }}
      busy={acting}
      gate={gatePullAction(action, pr, access)}
      {...look}
      onConfirm={async () => {
        const result = await perform(action);
        if (result.ok) toast.success(PULL_ACTION_COPY[action].done);
        else toast.error(gitHubErrorText(result, 'Action failed'));
      }}
    />
  );

  const checkout = async (mode: 'worktree' | 'current') => {
    if (mode === 'current' && useGitStore.getState().directories.get(directory)?.status?.isClean === false) {
      toast.error('Commit or stash your changes first, or use Check out for a new worktree.');
      return;
    }
    setCheckingOut(true);
    try {
      const result = await store().checkout(directory, repo, number, mode, github);
      if (!result.ok) return void toast.error(gitHubErrorText(result, 'Checkout failed'));
      // The server made the worktree or switched the branch; the sidebar lists it once re-read.
      await refreshWorktreeTopology(directory, gitApi);
      setCheckedOut({ path: result.path ?? null, branch: result.branch ?? '' });
      toast.success(mode === 'worktree' ? 'Worktree created' : 'Branch checked out');
    } finally {
      setCheckingOut(false);
    }
  };

  // The remembered method may not be allowed here; then the first one that is takes its place.
  const mergeOptions = PULL_MERGE_METHODS.map((option) => ({ ...option, gate: gatePullAction(option.id, pr, access) }));
  const canMerge = mergeOptions.filter((option) => option.gate.allowed);
  const merge = canMerge.find((option) => option.id === mergeChoice) ?? canMerge[0]
    ?? mergeOptions.find((option) => option.id === mergeChoice) ?? mergeOptions[0];

  return (
    <GitHubDetailPage
      kind="pr"
      directory={directory}
      repo={repo}
      number={number}
      item={item}
      loaded={pr !== null}
      error={entry?.error ?? null}
      stale={entry?.stale ?? false}
      permissionsUnknown={access.permissionFallback}
      onRetry={refresh}
      onBack={() => store().selectPullRequest(directory, null, null)}
      branches={item ? (
        <>
          <code className="shrink-0 truncate" title={item.base}>{item.base}</code>
          <span className="shrink-0" aria-label="receives changes from">←</span>
          <code className="min-w-0 flex-1 truncate" title={item.head}>{item.head}</code>
          {filesCount !== null ? (
            <span className="inline-flex shrink-0 items-center gap-1 tabular-nums">
              <Icon name="file-code" className="size-3 shrink-0" aria-hidden="true" />
              {filesCount} {filesCount === 1 ? 'file' : 'files'}
            </span>
          ) : null}
          <GitHubDiffStat additions={item.additions} deletions={item.deletions} />
        </>
      ) : null}
      actions={pr ? (
        <>
          <div className="flex flex-wrap items-center gap-1.5 px-3 pt-1 pb-2" aria-label="Pull request actions">
            {pr.state !== 'open' ? actionButton('reopen', 'history', 'Reopen') : (
              <>
                {pr.draft ? actionButton('ready', 'git-pull-request', 'Ready for review', { variant: 'default' }) : (
                  <>
                    <GitHubSplitAction
                      label="Merge pull request"
                      disabled={canMerge.length === 0 || acting}
                      variant="default"
                      options={mergeOptions}
                      value={merge.id}
                      onChange={(method) => {
                        setMergeChoice(method);
                        store().setMergeMethod(repo, method);
                      }}
                    >
                      {actionButton(merge.id, 'git-merge', merge.id === 'merge' ? 'Merge pull request' : merge.label, { variant: 'default' })}
                    </GitHubSplitAction>
                    {actionButton('draft', 'pencil', 'Convert to draft')}
                  </>
                )}
                {actionButton('close', 'close', 'Close', { destructive: true })}
              </>
            )}
            <GitHubActionButton icon="git-branch" label={checkingOut ? 'Checking out…' : 'Check out'} title="Check out in a new worktree" disabled={checkingOut} onClick={() => void checkout('worktree')} />
            <GitHubConfirmButton icon="git-branch" label="Check out here" copy={CHECKOUT_HERE} busy={checkingOut} onConfirm={() => checkout('current')} />
            <GitHubActionButton
              icon="send-plane-2"
              label={isSending ? 'Asking…' : 'Ask agent'}
              title="Add this pull request to the composer"
              disabled={isSending}
              onClick={() => void send('pr')}
            />
            <GitHubActionButton icon="external-link" label="Review on GitHub" variant="ghost" onClick={() => void openExternalUrl(pr.url)} />
            <GitHubMoreMenu kind="pr" url={pr.url} editGate={editGate} onEditTitle={() => setEditingTitle(true)} />
          </div>
          <BranchStatusStrip pr={pr} updateButton={actionButton('update-branch', 'refresh', 'Update branch')} />
        </>
      ) : null}
      tabs={pr ? [
        { id: 'summary', label: 'Summary' },
        ...(hideFilesTab ? [] : [{ id: 'files', label: 'Code', hint: `${filesCount ?? 0}${pendingReviewCount > 0 ? ` · ${pendingReviewCount} pending` : ''}` }]),
        {
          id: 'checks',
          label: 'Checks',
          hint: checks ? `${checks.success}/${checks.total}` : undefined,
          glyph: checks ? <GitHubChecksGlyph state={checks.state} /> : undefined,
        },
      ] : []}
      activeTab={tab}
      onTabChange={setTab}
    >
      {pr && editingTitle ? <GitHubTitleEditor title={pr.title} onSave={(title) => update({ title })} onClose={() => setEditingTitle(false)} /> : null}
      {checkedOut ? (
        <p className="flex flex-wrap items-center gap-1.5 typography-micro text-muted-foreground">
          <Icon name="check" className="size-3.5 shrink-0 text-[var(--status-success)]" />
          <span>Ready on {checkedOut.branch}{checkedOut.path ? ` at ${checkedOut.path}` : ''}.</span>
          {checkedOut.path ? (
            <Button
              type="button"
              size="xs"
              onClick={() => {
                useSessionUIStore.getState().openNewSessionDraft({ directoryOverride: checkedOut.path });
              }}
            >
              Open session here
            </Button>
          ) : null}
          <Button type="button" variant="ghost" size="xs" onClick={() => setCheckedOut(null)} aria-label="Dismiss checkout result">Dismiss</Button>
        </p>
      ) : null}

      {pr && tab === 'summary' ? (
        <>
          <div className="flex flex-col gap-1.5 py-1">
            <GitHubMetaRow icon="user" label="Reviewers">
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                <GitHubPeople users={pr.requestedReviewers} none="None" />
                <span className="typography-micro tabular-nums text-muted-foreground">
                  {pr.reviewSummary.approvals} approvals · {pr.reviewSummary.changesRequested} changes requested · {pr.reviewSummary.commented} commented
                </span>
              </span>
            </GitHubMetaRow>
            <GitHubMetaRow icon="list-unordered" label="Labels">
              <span className="flex min-w-0 flex-wrap items-center gap-1"><GitHubLabels labels={pr.labels} /></span>
            </GitHubMetaRow>
          </div>
          <GitHubDescription
            id={`pr-${number}-description`}
            body={pr.body ?? ''}
            html={pr.bodyHtml ?? null}
            url={pr.url}
            gate={editGate}
            onSave={(body) => update({ body })}
          />
          <GitHubComments
            id={`pr-${number}-comments`}
            comments={comments?.data?.comments ?? []}
            loading={comments?.isLoading ?? false}
            error={comments?.error ?? null}
            hasMore={comments?.data?.nextCursor != null}
            onLoadMore={() => void store().loadMoreComments(directory, repo, number, github)}
            onRetry={() => void store().refreshComments(directory, repo, number, github)}
            action={hideFilesTab ? <PullReviewControl directory={directory} repo={repo} number={number} github={github} access={access} /> : null}
          >
            <GitHubCommentComposer
              kind="pr"
              repo={repo}
              number={number}
              gate={gateComment(access)}
              followUp={pr.state === 'merged' ? null : {
                kind: pr.state === 'open' ? 'close' : 'reopen',
                gate: gatePullAction(pr.state === 'open' ? 'close' : 'reopen', pr, access),
                run: () => perform(pr.state === 'open' ? 'close' : 'reopen'),
              }}
              onPost={(body) => store().addComment(directory, repo, number, body, github)}
            />
          </GitHubComments>
        </>
      ) : null}
      {pr && tab === 'files' ? (
        <PullFilesTab
          threads={detail?.threads ?? NO_THREADS}
          threadsError={detail?.sectionErrors?.threads ?? null}
          onRetryDetail={refresh}
          directory={directory}
          repo={repo}
          number={number}
          github={github}
          access={access}
          headSha={pr.headSha ?? null}
        />
      ) : null}
      {pr && tab === 'checks' ? <PullChecksTab directory={directory} repo={repo} number={number} github={github} /> : null}
    </GitHubDetailPage>
  );
};
