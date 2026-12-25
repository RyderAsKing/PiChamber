import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import type { GitHubAPI, GitHubIssueGetResult, GitHubIssueSummary } from '@/lib/api/types';
import { subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { createGitHubListCore, type GitHubActionResult, type GitHubCollection, type GitHubListSlice } from './github/githubListCore';

type IssuesStateFilter = 'open' | 'closed' | 'all';
type IssuesInvolvementFilter = 'all' | 'mine' | 'assigned' | 'mentioned';

export type IssuesFilters = {
  state: IssuesStateFilter;
  involvement: IssuesInvolvementFilter;
  labels: string;
  search: string;
  sort: 'updated' | 'newest' | 'oldest';
};

export type IssuesCollection = GitHubCollection;

export type IssuesRemoteQuery = {
  state: IssuesStateFilter;
  involvement: IssuesInvolvementFilter;
  labels: string;
  q: string;
};

export type IssueStatePatch = {
  state: 'open' | 'closed';
  /** Required by the server when closing; omitted when reopening. */
  stateReason?: 'completed' | 'not_planned';
};

type IssuePatch = { title?: string; body?: string; labels?: string[]; assignees?: string[] } & Partial<IssueStatePatch>;

const core = createGitHubListCore<GitHubIssueSummary, IssuesRemoteQuery, IssuesFilters, GitHubIssueGetResult>({
  kind: 'issues',
  errorFallback: 'Issue request failed',
  busyMessage: 'An update is already in progress',
  defaultFilters: { state: 'open', involvement: 'all', labels: '', search: '', sort: 'updated' },
  fetchList: (github, directory, repo, query) => github.issuesList(directory, repo, query),
  fetchDetail: (github, directory, repo, number) => github.issueGet(directory, repo, number),
  fetchComments: (github, directory, repo, number, cursor) => github.issueComments(directory, repo, number, cursor),
  postComment: (github, directory, repo, number, body) => github.issueComment(directory, repo, number, body),
});

const applyPatch = (detail: GitHubIssueGetResult, patch: IssuePatch): GitHubIssueGetResult | null => {
  const { issue } = detail;
  return issue && {
    ...detail,
    issue: {
      ...issue,
      title: patch.title ?? issue.title,
      body: patch.body ?? issue.body,
      state: patch.state ?? issue.state,
      stateReason: patch.state ? (patch.stateReason ?? null) : issue.stateReason,
      labels: patch.labels?.map((name) => ({ name })) ?? issue.labels,
      assignees: patch.assignees?.map((login) => ({ login })) ?? issue.assignees,
    },
  };
};

type Slice = GitHubListSlice<IssuesFilters>;

const createStore = (
  set: (update: Partial<Slice> | ((state: Slice) => Partial<Slice>)) => void,
  get: () => Slice,
) => {
  const { change, create: createItem, select, ...shared } = core.createSlice(set, get);
  return {
    ...shared,
    selectIssue: select,

    updateIssue: (
      directory: string, repo: string, number: number, patch: IssuePatch, github: GitHubAPI,
    ): Promise<GitHubActionResult> => change(
      { directory, repo, number, github },
      () => github.issueUpdate(directory, repo, number, patch),
      { exclusive: true, lists: true, optimistic: (detail) => applyPatch(detail, patch) },
    ),

    createIssue: (
      { directory, repo, ...issue }: {
        directory: string; repo: string; title: string; body?: string; labels?: string[]; assignees?: string[];
      },
      github: GitHubAPI,
    ) => createItem(
      directory, repo, github,
      async () => (await github.issueCreate(directory, repo, issue)).issue.number,
    ),
  };
};

export const useGitHubIssuesStore = create<ReturnType<typeof createStore>>()(devtools(createStore, { name: 'github-issues-store' }));

subscribeRuntimeEndpointChanged(() => useGitHubIssuesStore.getState().resetForRuntimeSwitch());

export const getIssuesLocalIndex = core.getLocalIndex;
export const findIssueSeed = core.findItem;
export const useIssuesCollectionEntry = core.useCollectionEntry;
export const useIssuesRemoteEntry = core.useSearchEntry;
export const useIssueDetailEntry = core.useDetailEntry;
export const useIssueCommentsEntry = core.useCommentsEntry;

export const useIssuesFilters = (directory: string | null, repo: string | null) =>
  useGitHubIssuesStore((state) => core.selectFilters(state, directory, repo));

export const useIssuesSelection = (directory: string | null) =>
  useGitHubIssuesStore((state) => core.selectSelection(state, directory));
