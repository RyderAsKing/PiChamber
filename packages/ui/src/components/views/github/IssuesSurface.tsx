import React from 'react';
import { Icon } from '@/components/icon/Icon';
import type { GitHubIssueSummary } from '@/lib/api/types';
import {
  getIssuesLocalIndex,
  useGitHubIssuesStore,
  useIssuesCollectionEntry,
  useIssuesFilters,
  useIssuesRemoteEntry,
  useIssuesSelection,
  type IssuesFilters,
  type IssuesRemoteQuery,
} from '@/stores/useGitHubIssuesStore';
import { subscribeToAgentTurnCompletion } from '@/stores/useGitHubPullRequestsStore';
import { GitHubStateGlyph } from './GitHubDetailScaffold';
import { GitHubList, type GitHubSurfaceHeader } from './GitHubList';
import { GitHubRow, GitHubRowAuthor, GitHubRowLabels } from './GitHubRow';
import { GitHubSurfaceShell, type GitHubTarget } from './GitHubSurfaceShell';
import { filterIssueItems } from './githubListFiltering';
import type { GitHubListSource } from './useGitHubList';
import { IssueDetail } from './issues/IssueDetail';
import { NewIssueForm } from './issues/NewIssueForm';

const ISSUES: GitHubListSource<GitHubIssueSummary, IssuesFilters, IssuesRemoteQuery> = {
  noun: 'issue',
  states: [{ id: 'open', label: 'Open' }, { id: 'closed', label: 'Closed' }, { id: 'all', label: 'All' }],
  involvements: [
    { id: 'all', label: 'All' },
    { id: 'mine', label: 'Created by me' },
    { id: 'assigned', label: 'Assigned to me' },
    { id: 'mentioned', label: 'Mentioned' },
  ],
  useFilters: useIssuesFilters,
  useCollection: useIssuesCollectionEntry,
  useRemote: useIssuesRemoteEntry,
  loaded: getIssuesLocalIndex,
  filter: filterIssueItems,
  query: ({ state, involvement, labels, search }) => ({ state, involvement, labels: labels.trim(), q: search.trim() }),
  remoteInvolvement: 'mentioned',
  actions: useGitHubIssuesStore.getState,
};

const Issues: React.FC<GitHubTarget & GitHubSurfaceHeader> = ({ directory, repo, github, ...header }) => {
  const selection = useIssuesSelection(directory);
  const [creating, setCreating] = React.useState(false);
  const select = (number: number) => useGitHubIssuesStore.getState().selectIssue(directory, repo, number);

  if (creating) {
    return (
      <NewIssueForm
        directory={directory}
        repo={repo}
        github={github}
        onCancel={() => setCreating(false)}
        onCreated={(number) => {
          setCreating(false);
          select(number);
        }}
      />
    );
  }
  if (selection.repo === repo && selection.number !== null) {
    return <IssueDetail key={selection.number} directory={directory} repo={repo} number={selection.number} github={github} />;
  }
  return (
    <GitHubList
      source={ISSUES}
      directory={directory}
      repo={repo}
      github={github}
      onOpen={select}
      onNew={() => setCreating(true)}
      renderRow={(issue) => (
        <GitHubRow
          glyph={<GitHubStateGlyph kind="issue" state={issue.state} />}
          number={`#${issue.number}`}
          title={issue.title}
          signals={issue.comments ? (
            <span
              className="inline-flex shrink-0 items-center gap-0.5 typography-micro tabular-nums text-muted-foreground"
              title={`${issue.comments} comments`}
              aria-label={`${issue.comments} comments`}
            >
              <Icon name="chat-1" className="size-3.5" />
              {issue.comments}
            </span>
          ) : null}
          meta={
            <>
              <GitHubRowAuthor login={issue.author?.login} avatarUrl={issue.author?.avatarUrl} />
              <GitHubRowLabels labels={issue.labels ?? []} />
            </>
          }
          updatedAt={issue.updatedAt}
          onOpen={() => select(issue.number)}
          ariaLabel={`Open issue #${issue.number} ${issue.title}`}
        />
      )}
      {...header}
    />
  );
};

/** A repository's issues: the list, one issue, or the form for a new one. */
export const IssuesSurface: React.FC<GitHubSurfaceHeader> = (header) => {
  // The agent may have changed an issue, so the open one is read again after its turn.
  React.useEffect(() => subscribeToAgentTurnCompletion((directory) => {
    useGitHubIssuesStore.getState().notifyAgentTurnComplete(directory);
  }), []);
  return (
    <GitHubSurfaceShell noun="issues">
      {(target) => <Issues key={target.repo} {...target} {...header} />}
    </GitHubSurfaceShell>
  );
};
