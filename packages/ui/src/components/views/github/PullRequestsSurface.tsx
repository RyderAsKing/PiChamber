import React from 'react';
import type { GitHubPullRequestSummary } from '@/lib/api/types';
import { selectPrChecksIndex, useGitHubPrStatusStore } from '@/stores/useGitHubPrStatusStore';
import {
  getPullsLocalIndex,
  subscribeToAgentTurnCompletion,
  useGitHubPullRequestsStore,
  usePullsCollectionEntry,
  usePullsFilters,
  usePullsRemoteEntry,
  usePullsSelection,
  type PullsFilters,
  type PullsRemoteQuery,
} from '@/stores/useGitHubPullRequestsStore';
import { GitHubChecksGlyph, GitHubDiffStat, GitHubStateGlyph } from './GitHubDetailScaffold';
import { GitHubList, type GitHubSurfaceHeader } from './GitHubList';
import { GitHubRow, GitHubRowAuthor, GitHubRowBranches } from './GitHubRow';
import { GitHubSurfaceShell, type GitHubTarget } from './GitHubSurfaceShell';
import { filterPullItems } from './githubListFiltering';
import type { GitHubListSource } from './useGitHubList';
import { PullDetail } from './pulls/PullDetail';

const PULLS: GitHubListSource<GitHubPullRequestSummary, PullsFilters, PullsRemoteQuery> = {
  noun: 'pull request',
  states: [
    { id: 'open', label: 'Open' },
    { id: 'closed', label: 'Closed' },
    { id: 'merged', label: 'Merged' },
    { id: 'all', label: 'All' },
  ],
  involvements: [
    { id: 'all', label: 'All' },
    { id: 'mine', label: 'Created by me' },
    { id: 'review', label: 'Review requested' },
    { id: 'assigned', label: 'Assigned to me' },
  ],
  useFilters: usePullsFilters,
  useCollection: usePullsCollectionEntry,
  useRemote: usePullsRemoteEntry,
  loaded: getPullsLocalIndex,
  filter: filterPullItems,
  query: ({ state, involvement, search }) => ({ state, involvement, q: search.trim() }),
  actions: useGitHubPullRequestsStore.getState,
};

const PullRow: React.FC<{ pr: GitHubPullRequestSummary; onOpen: () => void }> = ({ pr, onOpen }) => {
  // The checks of a branch someone has open are known already; other rows show none.
  const checks = useGitHubPrStatusStore((state) => selectPrChecksIndex(state.results).get(pr.url) ?? null);
  return (
    <GitHubRow
      glyph={<GitHubStateGlyph kind="pr" state={pr.state} draft={pr.draft} />}
      glyphBelow={<GitHubChecksGlyph state={checks} />}
      number={`#${pr.number}`}
      title={pr.title}
      status={<GitHubDiffStat additions={pr.additions} deletions={pr.deletions} className="typography-micro" />}
      meta={
        <>
          <GitHubRowAuthor login={pr.author?.login} avatarUrl={pr.author?.avatarUrl} />
          <GitHubRowBranches head={pr.head} base={pr.base} />
          {pr.draft ? <span className="shrink-0 rounded bg-[var(--surface-muted)] px-1">Draft</span> : null}
        </>
      }
      updatedAt={pr.updatedAt}
      onOpen={onOpen}
      ariaLabel={`Open pull request #${pr.number} ${pr.title}`}
    />
  );
};

const PullRequests: React.FC<GitHubTarget & GitHubSurfaceHeader & { hideFilesTab: boolean }> = ({ directory, repo, github, hideFilesTab, ...header }) => {
  const selection = usePullsSelection(directory);
  const select = (number: number) => useGitHubPullRequestsStore.getState().selectPullRequest(directory, repo, number);

  if (selection.repo === repo && selection.number !== null) {
    return <PullDetail key={selection.number} directory={directory} repo={repo} number={selection.number} github={github} hideFilesTab={hideFilesTab} />;
  }
  return (
    <GitHubList
      source={PULLS}
      directory={directory}
      repo={repo}
      github={github}
      onOpen={select}
      renderRow={(pr) => <PullRow pr={pr} onOpen={() => select(pr.number)} />}
      {...header}
    />
  );
};

/** A repository's pull requests: the list, or one of them. */
export const PullRequestsSurface: React.FC<GitHubSurfaceHeader & { hideFilesTab?: boolean }> = ({ hideFilesTab = false, ...header }) => {
  React.useEffect(() => subscribeToAgentTurnCompletion(), []);
  return (
    <GitHubSurfaceShell noun="pull requests">
      {(target) => <PullRequests key={target.repo} {...target} {...header} hideFilesTab={hideFilesTab} />}
    </GitHubSurfaceShell>
  );
};
