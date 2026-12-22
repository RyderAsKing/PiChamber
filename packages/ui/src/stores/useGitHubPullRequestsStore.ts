import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import type {
  GitHubAPI,
  GitHubChecksResult,
  GitHubPullRequestAction,
  GitHubPullRequestDetail,
  GitHubPullRequestDetailResult,
  GitHubPullRequestFilesResult,
  GitHubPullRequestSummary,
} from '@/lib/api/types';
import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { normalizeDirectoryPathKey } from '@/lib/directoryPathKey';
import { subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { useNotificationStore } from '@/sync/notification-store';
import {
  buildGitHubResourceKey,
  createKeyedAsyncResource,
  toGitHubError,
  useKeyedResourceEntry,
} from './github/githubAsyncResource';
import { createGitHubListCore, type GitHubActionResult, type GitHubCollection, type GitHubListSlice } from './github/githubListCore';
import { useGitHubPrStatusStore } from './useGitHubPrStatusStore';
import { getSafeStorage } from './utils/safeStorage';

type PullsStateFilter = 'open' | 'closed' | 'merged' | 'all';
type PullsInvolvementFilter = 'all' | 'mine' | 'review' | 'assigned';

export type PullsFilters = {
  state: PullsStateFilter;
  involvement: PullsInvolvementFilter;
  search: string;
  sort: 'updated' | 'newest' | 'oldest';
};

/** `closed` holds the merged ones too; the list splits them by `mergedAt`. */
export type PullsCollection = GitHubCollection;

export type PullsRemoteQuery = {
  state: PullsStateFilter;
  involvement: PullsInvolvementFilter;
  q: string;
};

export type PullMergeMethod = 'merge' | 'squash' | 'rebase';

const isMergeMethod = (value: string | null): value is PullMergeMethod =>
  value === 'merge' || value === 'squash' || value === 'rebase';

const mergeMethodStorageKey = (repo: string): string => `pichamber:pr-merge-method:${repo}`;

export const readMergeMethod = (repo: string): PullMergeMethod | null => {
  const saved = getSafeStorage().getItem(mergeMethodStorageKey(repo));
  return isMergeMethod(saved) ? saved : null;
};

const core = createGitHubListCore<GitHubPullRequestSummary, PullsRemoteQuery, PullsFilters, GitHubPullRequestDetailResult>({
  kind: 'pulls',
  errorFallback: 'Pull request request failed',
  busyMessage: 'Action already in progress',
  defaultFilters: { state: 'open', involvement: 'all', search: '', sort: 'updated' },
  fetchList: (github, directory, repo, query) => github.pullsList(directory, repo, query),
  fetchDetail: (github, directory, repo, number) => github.pullGet(directory, repo, number),
  fetchComments: (github, directory, repo, number, cursor) => github.pullComments(directory, repo, number, cursor),
  postComment: (github, directory, repo, number, body) => github.pullComment(directory, repo, number, body),
});

const files = createKeyedAsyncResource<GitHubPullRequestFilesResult>();
const checks = createKeyedAsyncResource<GitHubChecksResult>();
const filesKey = (repo: string, number: number) => buildGitHubResourceKey([repo, 'pull-files', number]);
const checksKey = (repo: string, number: number) => buildGitHubResourceKey([repo, 'pull-checks', number]);

const patchPull = (
  detail: GitHubPullRequestDetailResult,
  patch: Partial<GitHubPullRequestDetail>,
): GitHubPullRequestDetailResult | null => detail.pr && { ...detail, pr: { ...detail.pr, ...patch } };

const pullAfter = (action: GitHubPullRequestAction): Partial<GitHubPullRequestDetail> => {
  if (isMergeMethod(action)) return { state: 'merged' };
  switch (action) {
    case 'close': return { state: 'closed' };
    case 'reopen': return { state: 'open' };
    case 'ready': return { draft: false };
    case 'draft': return { draft: true };
    default: return {};
  }
};

type Slice = GitHubListSlice<PullsFilters>;

const createStore = (
  set: (update: Partial<Slice> | ((state: Slice) => Partial<Slice>)) => void,
  get: () => Slice,
) => {
  const { change, create: createItem, select, ...shared } = core.createSlice(set, get);

  const refreshChecks = (directory: string, repo: string, number: number, github: GitHubAPI) =>
    checks.refresh(checksKey(repo, number), () => github.pullChecks(directory, repo, number, true));

  const setMergeMethod = (repo: string, method: PullMergeMethod): void =>
    getSafeStorage().setItem(mergeMethodStorageKey(repo), method);

  return {
    ...shared,
    selectPullRequest: select,
    setMergeMethod,
    refreshChecks,

    ensureFiles: (directory: string, repo: string, number: number, github: GitHubAPI) =>
      files.ensure(filesKey(repo, number), () => github.pullFiles(directory, repo, number)),

    loadMoreFiles: (directory: string, repo: string, number: number, github: GitHubAPI) => files.loadMore(
      filesKey(repo, number),
      (cursor) => github.pullFiles(directory, repo, number, cursor),
      (current, page) => {
        const seen = new Set(current.files.map((file) => file.filename));
        return { ...page, files: [...current.files, ...page.files.filter((file) => !seen.has(file.filename))] };
      },
    ),

    ensureChecks: (directory: string, repo: string, number: number, github: GitHubAPI) =>
      checks.ensure(checksKey(repo, number), () => github.pullChecks(directory, repo, number, true)),

    performAction: (
      directory: string, repo: string, number: number, action: GitHubPullRequestAction, github: GitHubAPI,
    ): Promise<GitHubActionResult> => change(
      { directory, repo, number, github },
      async () => {
        await github.pullAction(directory, repo, number, action);
        if (isMergeMethod(action)) setMergeMethod(repo, action);
      },
      {
        exclusive: true,
        lists: true,
        optimistic: (detail) => patchPull(detail, pullAfter(action)),
        alsoRefresh: () => refreshChecks(directory, repo, number, github),
      },
    ),

    updateTitleBody: (
      directory: string, repo: string, number: number, patch: { title?: string; body?: string }, github: GitHubAPI,
    ): Promise<GitHubActionResult> => change(
      { directory, repo, number, github },
      () => github.pullUpdate(directory, repo, number, patch),
      {
        lists: true,
        optimistic: (detail) => patchPull(detail, {
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.body !== undefined ? { body: patch.body } : {}),
        }),
      },
    ),

    submitReview: (
      directory: string,
      repo: string,
      number: number,
      review: Parameters<GitHubAPI['pullReview']>[3],
      github: GitHubAPI,
    ): Promise<GitHubActionResult> => change(
      { directory, repo, number, github },
      () => github.pullReview(directory, repo, number, review),
    ),

    threadAction: (
      directory: string,
      repo: string,
      number: number,
      threadId: string,
      action: Parameters<GitHubAPI['pullThread']>[4],
      github: GitHubAPI,
    ): Promise<GitHubActionResult> => change(
      { directory, repo, number, github },
      () => github.pullThread(directory, repo, number, threadId, action),
    ),

    checkout: async (
      directory: string, repo: string, number: number, mode: 'worktree' | 'current', github: GitHubAPI,
    ): Promise<GitHubActionResult & { path?: string | null; branch?: string }> => {
      try {
        const { path, branch } = await github.pullCheckout(directory, repo, number, mode);
        return { ok: true, path, branch };
      } catch (error) {
        return { ok: false, error: toGitHubError(error) };
      }
    },

    createPullRequest: (input: Parameters<GitHubAPI['pullCreate']>[0], github: GitHubAPI) => createItem(
      input.directory, input.repo, github,
      async () => (await github.pullCreate(input)).pr.number,
    ),

    rerunFailedChecks: async (
      directory: string, repo: string, runId: number, github: GitHubAPI,
    ): Promise<GitHubActionResult> => {
      try {
        await github.checksRerun(directory, repo, runId);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: toGitHubError(error) };
      }
    },

    notifyAgentTurnComplete: (directory: string): void => {
      shared.notifyAgentTurnComplete(directory);
      const github = getRegisteredRuntimeAPIs()?.github;
      if (!github) return;
      const directoryKey = normalizeDirectoryPathKey(directory.trim());
      const { results, refresh } = useGitHubPrStatusStore.getState();
      for (const key of Object.keys(results)) {
        const [, entryDirectory, branch] = key.split('\n');
        if (branch && entryDirectory === directoryKey) void refresh(directoryKey, branch, github, { force: true }).catch(() => {});
      }
    },

    resetForRuntimeSwitch: (): void => {
      shared.resetForRuntimeSwitch();
      files.reset();
      checks.reset();
    },
  };
};

export const useGitHubPullRequestsStore = create<ReturnType<typeof createStore>>()(devtools(createStore, { name: 'github-pull-requests-store' }));

subscribeRuntimeEndpointChanged(() => useGitHubPullRequestsStore.getState().resetForRuntimeSwitch());

/**
 * Tells the store about every agent turn that ends from now on. The notices come from live lifecycle events only, so
 * opening an old session counts as nothing. Returns the cleanup.
 */
export const subscribeToAgentTurnCompletion = (onTurn?: (directory: string) => void): (() => void) => {
  const seenIds = new Set<string>();
  const takeNew = () => useNotificationStore.getState().list.filter((notice) => {
    const id = `${notice.type}:${notice.session ?? ''}:${notice.time}`;
    return !seenIds.has(id) && seenIds.add(id);
  });
  takeNew();
  return useNotificationStore.subscribe(() => {
    for (const notice of takeNew()) {
      if (notice.type !== 'turn-complete' || !notice.directory) continue;
      useGitHubPullRequestsStore.getState().notifyAgentTurnComplete(notice.directory);
      onTurn?.(notice.directory);
    }
  });
};

export const getPullsCollectionEntry = core.getCollectionEntry;
export const getPullsRemoteEntry = core.getSearchEntry;
export const getPullDetailEntry = core.getDetailEntry;
export const getPullCommentsEntry = core.getCommentsEntry;
export const getPullsLocalIndex = core.getLocalIndex;
export const findPullSeed = core.findItem;
export const usePullsCollectionEntry = core.useCollectionEntry;
export const usePullsRemoteEntry = core.useSearchEntry;
export const usePullDetailEntry = core.useDetailEntry;
export const usePullCommentsEntry = core.useCommentsEntry;

export const usePullFilesEntry = (repo: string | null, number: number | null) =>
  useKeyedResourceEntry(files, repo && number !== null ? filesKey(repo, number) : null);

export const usePullChecksEntry = (repo: string | null, number: number | null) =>
  useKeyedResourceEntry(checks, repo && number !== null ? checksKey(repo, number) : null);

export const usePullsFilters = (directory: string | null, repo: string | null) =>
  useGitHubPullRequestsStore((state) => core.selectFilters(state, directory, repo));

export const usePullsSelection = (directory: string | null) =>
  useGitHubPullRequestsStore((state) => core.selectSelection(state, directory));
