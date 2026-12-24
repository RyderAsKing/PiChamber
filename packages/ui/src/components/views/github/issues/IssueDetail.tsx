import React from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui';
import type { GitHubAPI, GitHubIssue, GitHubLinkedPullRequest } from '@/lib/api/types';
import { openExternalUrl } from '@/lib/url';
import {
  findIssueSeed,
  useGitHubIssuesStore,
  useIssueCommentsEntry,
  useIssueDetailEntry,
} from '@/stores/useGitHubIssuesStore';
import { useGitHubScope } from '@/stores/useGitHubScopeStore';
import { GitHubMetaRow, GitHubStateGlyph } from '../GitHubDetailScaffold';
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
import { GitHubAssigneePicker, GitHubLabelPicker, useRepoMeta } from '../GitHubMetaPickers';
import { GitHubRow } from '../GitHubRow';
import { linkGitHubItemInComposer } from '../agent/githubLink';
import { useStartIssueSession } from '../agent/useStartIssueSession';
import { shortRepoRef } from '../githubBody';
import { gate, gateComment, needsPush, needsPushOrAuthor, viewerAccess } from '../githubPermissions';
import { openPullRequestInSurface } from '../openPullRequestInSurface';
import { CLOSE_OPTIONS, ISSUE_STATE_ACTIONS, type IssueStateAction } from './issueLogic';
import { StartSessionDialog } from './StartSessionDialog';
import { errorMessage } from '@/lib/errorMessage';

const LabelsAndAssigneesEditor: React.FC<{
  directory: string;
  repo: string;
  github: GitHubAPI;
  issue: GitHubIssue;
  busy: boolean;
  onSave: (patch: { labels: string[]; assignees: string[] }) => void;
  onClose: () => void;
}> = ({ directory, repo, github, issue, busy, onSave, onClose }) => {
  const [labels, setLabels] = React.useState(() => (issue.labels ?? []).map((label) => label.name));
  const [assignees, setAssignees] = React.useState(() => (issue.assignees ?? []).map((user) => user.login));
  const candidates = useRepoMeta(directory, repo, github);
  return (
    <div className="flex flex-col gap-2 py-1">
      <p className="typography-micro font-medium text-muted-foreground">Labels</p>
      <GitHubLabelPicker candidates={candidates.labels} loading={candidates.loading} selected={labels} onChange={setLabels} />
      <p className="typography-micro font-medium text-muted-foreground">Assignees</p>
      <GitHubAssigneePicker candidates={candidates.assignees} loading={candidates.loading} selected={assignees} onChange={setAssignees} />
      <div className="flex gap-2">
        <Button type="button" size="sm" onClick={() => onSave({ labels, assignees })} disabled={busy}>Save</Button>
        <Button type="button" variant="outline" size="sm" onClick={onClose} disabled={busy}>Cancel</Button>
      </div>
    </div>
  );
};

/** Pull requests that mention the issue: ones in scope open here, the rest on GitHub. */
const LinkedPullRequests: React.FC<{ directory: string; repo: string; linked: GitHubLinkedPullRequest[] }> = ({ directory, repo, linked }) => {
  const { scope } = useGitHubScope(directory);
  const inScope = (ref: string) => [repo, ...(scope?.repositories ?? []).map((entry) => `${entry.host}/${entry.owner}/${entry.repo}`)]
    .some((known) => known.toLowerCase() === ref.toLowerCase());
  return (
    <ul className="flex min-w-0 flex-col">
      {linked.map((pr) => (
        <li key={`${pr.repoRef}#${pr.number}`}>
          <GitHubRow
            glyph={<GitHubStateGlyph kind="pr" state={pr.state} draft={pr.draft} />}
            number={`#${pr.number}`}
            title={pr.title || '(no title)'}
            meta={<span className="truncate">{shortRepoRef(pr.repoRef)}{inScope(pr.repoRef) ? '' : ' · GitHub'}</span>}
            onOpen={() => {
              if (inScope(pr.repoRef)) openPullRequestInSurface(directory, pr.repoRef, pr.number);
              else void openExternalUrl(pr.url);
            }}
            ariaLabel={`Open linked pull request #${pr.number}: ${pr.title}`}
          />
        </li>
      ))}
    </ul>
  );
};

/**
 * One issue: its people, labels, and linked pull requests, then the description
 * and the comments. Actions the viewer may not take are disabled and say why;
 * when permissions could not be read they stay on and GitHub's answer is shown.
 */
export const IssueDetail: React.FC<{ directory: string; repo: string; number: number; github: GitHubAPI }> = ({ directory, repo, number, github }) => {
  const store = useGitHubIssuesStore.getState;
  const entry = useIssueDetailEntry(repo, number);
  const comments = useIssueCommentsEntry(repo, number);
  const acting = useGitHubIssuesStore((state) => state.actingActions[`${repo}#${number}`] ?? false);
  const { start: startSession, isStarting } = useStartIssueSession(github);
  const [closeAs, setCloseAs] = React.useState<Exclude<IssueStateAction, 'reopen'>>('close-completed');
  const [editingTitle, setEditingTitle] = React.useState(false);
  const [editingMeta, setEditingMeta] = React.useState(false);
  const [startOpen, setStartOpen] = React.useState(false);
  const [asking, setAsking] = React.useState(false);

  React.useEffect(() => {
    void store().ensureDetail(directory, repo, number, github);
    void store().ensureComments(directory, repo, number, github);
  }, [store, directory, repo, number, github]);

  const detail = entry?.data?.detail ?? null;
  const issue = detail?.issue ?? null;
  const access = viewerAccess(detail, issue?.author?.login);
  const closed = issue?.state === 'closed';
  const stateGate = gate(needsPushOrAuthor(access, closed ? 'reopen' : 'close'));
  const editGate = gate(needsPushOrAuthor(access, 'edit'));
  const labelsGate = gate(needsPush(access, 'change labels and assignees'));

  const refresh = () => void store().refreshDetail(directory, repo, number, github);
  const update = (patch: Parameters<ReturnType<typeof store>['updateIssue']>[3]) => store().updateIssue(directory, repo, number, patch, github);
  const saveOrSay = async (patch: Parameters<typeof update>[0]) => {
    const result = await update(patch);
    if (!result.ok) toast.error(gitHubErrorText(result, 'Update failed'));
    return result.ok;
  };
  const stateButton = (action: IssueStateAction) => (
    <GitHubConfirmButton
      icon={action === 'reopen' ? 'history' : 'close'}
      label={action === 'reopen' ? 'Reopen issue' : 'Close issue'}
      copy={ISSUE_STATE_ACTIONS[action].copy(number)}
      busy={acting}
      gate={stateGate}
      destructive={action !== 'reopen'}
      onConfirm={() => saveOrSay(ISSUE_STATE_ACTIONS[action].patch)}
    />
  );

  const askAgent = async () => {
    if (!issue) return;
    setAsking(true);
    try {
      const context = await github.agentContext(directory, repo, 'issue', number);
      linkGitHubItemInComposer({ kind: 'issue', number, title: issue.title, url: issue.url, contextText: context.text });
      toast.success('Added to composer');
    } catch (error) {
      toast.error(errorMessage(error, 'Failed to fetch GitHub context'));
    } finally {
      setAsking(false);
    }
  };

  return (
    <GitHubDetailPage
      kind="issue"
      directory={directory}
      repo={repo}
      number={number}
      item={issue ?? findIssueSeed(repo, number)}
      loaded={issue !== null}
      error={entry?.error ?? null}
      stale={entry?.stale ?? false}
      permissionsUnknown={access.permissionFallback}
      onRetry={refresh}
      onBack={() => store().selectIssue(directory, null, null)}
      primary={issue ? (
        <Button type="button" size="xs" onClick={() => setStartOpen(true)} disabled={isStarting} aria-label="Start session from issue">
          <Icon name="add-circle" className="size-3.5" />
          Start session
        </Button>
      ) : null}
      actions={issue ? (
        <div className="flex flex-wrap items-center gap-1.5 px-3 pt-1 pb-2" aria-label="Issue actions">
          {closed ? stateButton('reopen') : (
            <GitHubSplitAction label="Close issue" disabled={!stateGate.allowed || acting} variant="outline" options={CLOSE_OPTIONS} value={closeAs} onChange={setCloseAs}>
              {stateButton(closeAs)}
            </GitHubSplitAction>
          )}
          <GitHubActionButton icon="send-plane-2" label={asking ? 'Asking…' : 'Ask agent'} title="Add this issue to the composer" disabled={asking} onClick={() => void askAgent()} />
          <GitHubActionButton icon="external-link" label="Open on GitHub" variant="ghost" onClick={() => void openExternalUrl(issue.url)} />
          <GitHubMoreMenu kind="issue" url={issue.url} editGate={editGate} onEditTitle={() => setEditingTitle(true)} />
        </div>
      ) : null}
    >
      {issue ? (
        <>
          {editingTitle ? <GitHubTitleEditor title={issue.title} onSave={(title) => update({ title })} onClose={() => setEditingTitle(false)} /> : null}
          <div className="flex flex-col gap-1.5 py-1">
            <GitHubMetaRow icon="user" label="Assignees">
              <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                <GitHubPeople users={issue.assignees ?? []} none="Unassigned" />
              </span>
            </GitHubMetaRow>
            <GitHubMetaRow icon="list-unordered" label="Labels">
              <span className="flex min-w-0 flex-wrap items-center gap-1">
                <GitHubLabels labels={issue.labels ?? []} />
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setEditingMeta(true)}
                  aria-label="Edit labels and assignees"
                  title={labelsGate.reason ?? 'Edit labels and assignees'}
                  disabled={!labelsGate.allowed}
                >
                  Edit
                </Button>
              </span>
            </GitHubMetaRow>
            {issue.milestone ? (
              <GitHubMetaRow icon="time" label="Milestone">
                <span className="truncate typography-micro text-muted-foreground">{issue.milestone.title}</span>
              </GitHubMetaRow>
            ) : null}
            <GitHubMetaRow icon="git-pull-request" label="Linked PRs">
              {detail?.sectionErrors?.linkedPullRequests ? (
                <span className="flex items-center gap-2 typography-micro text-[var(--status-error)]" role="alert">
                  <span className="min-w-0 flex-1 truncate">Linked pull requests failed to load</span>
                  <Button type="button" variant="outline" size="xs" onClick={refresh}>Retry</Button>
                </span>
              ) : detail?.linkedPullRequests?.length ? (
                <LinkedPullRequests directory={directory} repo={repo} linked={detail.linkedPullRequests} />
              ) : (
                <span className="typography-micro text-muted-foreground">None</span>
              )}
            </GitHubMetaRow>
            {editingMeta ? (
              <LabelsAndAssigneesEditor
                directory={directory}
                repo={repo}
                github={github}
                issue={issue}
                busy={acting}
                onSave={async (patch) => { if (await saveOrSay(patch)) setEditingMeta(false); }}
                onClose={() => setEditingMeta(false)}
              />
            ) : null}
          </div>

          <GitHubDescription
            id={`issue-${number}-description`}
            body={issue.body ?? ''}
            html={issue.bodyHtml ?? null}
            url={issue.url}
            gate={editGate}
            onSave={(body) => update({ body })}
          />
          <GitHubComments
            id={`issue-${number}-comments`}
            comments={comments?.data?.comments ?? []}
            loading={comments?.isLoading ?? false}
            error={comments?.error ?? null}
            hasMore={comments?.data?.nextCursor != null}
            onLoadMore={() => void store().loadMoreComments(directory, repo, number, github)}
            onRetry={() => void store().refreshComments(directory, repo, number, github)}
          >
            <GitHubCommentComposer
              kind="issue"
              repo={repo}
              number={number}
              gate={gateComment(access)}
              followUp={{ kind: closed ? 'reopen' : 'close', gate: stateGate, run: () => update(ISSUE_STATE_ACTIONS[closed ? 'reopen' : closeAs].patch) }}
              onPost={(body) => store().addComment(directory, repo, number, body, github)}
            />
          </GitHubComments>
          <StartSessionDialog
            open={startOpen}
            onOpenChange={setStartOpen}
            issueNumber={number}
            issueTitle={issue.title}
            onChoose={(target) => {
              setStartOpen(false);
              void startSession({ directory, repo, number, title: issue.title, url: issue.url }, target);
            }}
          />
        </>
      ) : null}
    </GitHubDetailPage>
  );
};
