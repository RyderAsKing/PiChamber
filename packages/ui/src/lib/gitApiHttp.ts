import type { GitAPI, GitStatus, GitWorktree } from './api/types';
import { runtimeFetch } from './runtime-fetch';
import { getRuntimeKey } from './runtime-switch';

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
type RequestParts = { query?: Record<string, string | number | undefined>; body?: unknown };

/**
 * Answers kept for a short time and shared by whoever asks meanwhile. Failures
 * are never kept, nor is an answer that was already under way when `drop` was
 * called: it may describe the repository from before a change.
 */
const createCache = <T>(keepFor: (value: T) => number) => {
  const answers = new Map<string, { value: T; until: number }>();
  const running = new Map<string, Promise<T>>();
  return {
    read: async (key: string, load: () => Promise<T>): Promise<T> => {
      const answer = answers.get(key);
      if (answer && answer.until > Date.now()) return answer.value;
      const joined = running.get(key);
      if (joined) return joined;
      const task = load();
      running.set(key, task);
      try {
        const value = await task;
        if (running.get(key) === task) answers.set(key, { value, until: Date.now() + keepFor(value) });
        return value;
      } finally {
        if (running.get(key) === task) running.delete(key);
      }
    },
    drop: (key: string) => {
      answers.delete(key);
      running.delete(key);
    },
    clear: () => {
      answers.clear();
      running.clear();
    },
  };
};

const statuses = createCache<GitStatus>(() => 1_200);
const lightStatuses = createCache<GitStatus>(() => 1_200);
// `/check` spawns git per call. A folder can become a repository at any time
// (`git init`), but a repository rarely stops being one.
const repositories = createCache<boolean>((isRepository) => (isRepository ? 5 * 60_000 : 30_000));
const worktrees = createCache<GitWorktree[]>(() => 10_000);

const cacheKey = (directory: string): string => JSON.stringify([getRuntimeKey(), directory.trim()]);

/** Every git answer kept here belongs to one server. */
export const resetGitHttpCachesForRuntimeSwitch = (): void => {
  for (const cache of [statuses, lightStatuses, repositories, worktrees]) cache.clear();
};

/** Sends one request; a failure carries the server's own words, else "Failed to `action`". */
const request = async <T>(method: Method, directory: string, path: string, action: string, { query, body }: RequestParts = {}): Promise<T> => {
  const response = await runtimeFetch(`/api/git/${path}`, {
    query: { ...query, directory: directory || undefined },
    ...(method === 'GET' ? {} : { method }),
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (response.ok) return response.json();
  const failure = await response.json().catch(() => null) as { error?: unknown; code?: unknown; currentBranch?: unknown } | null;
  const error = new Error(typeof failure?.error === 'string' && failure.error ? failure.error : `Failed to ${action}`);
  // Checkout says why it was refused, so its callers can offer the next step.
  if (typeof failure?.code === 'string') Object.assign(error, { code: failure.code });
  if (typeof failure?.currentBranch === 'string' || failure?.currentBranch === null) Object.assign(error, { currentBranch: failure.currentBranch });
  throw error;
};

const get = <T>(directory: string, path: string, action: string, query?: RequestParts['query']) =>
  request<T>('GET', directory, path, action, { query });

/** A request that may change the repository, even one that fails partway. */
const change = async <T>(method: Method, directory: string, path: string, action: string, body?: unknown): Promise<T> => {
  const key = cacheKey(directory);
  try {
    return await request<T>(method, directory, path, action, { body });
  } finally {
    statuses.drop(key);
    lightStatuses.drop(key);
  }
};

const changeWorktrees = async <T>(method: Method, directory: string, action: string, body: { directory?: string }): Promise<T> => {
  const keys = [directory, body.directory].filter((entry) => entry !== undefined).map(cacheKey);
  try {
    return await change<T>(method, directory, 'worktrees', action, body);
  } finally {
    for (const key of keys) for (const cache of [statuses, lightStatuses, repositories, worktrees]) cache.drop(key);
  }
};

const changeIndex = async (directory: string, action: 'stage' | 'unstage', filePaths: string[]): Promise<void> => {
  const paths = filePaths.map((path) => path.trim()).filter(Boolean);
  if (paths.length === 0) throw new Error(`path is required to ${action} git changes`);
  await change('POST', directory, action, `${action} git changes`, { paths });
};

/** The server's git routes, one function each. */
export const gitApiHttp: Required<GitAPI> = {
  checkIsGitRepository: (directory) => repositories.read(cacheKey(directory), async () => {
    const answer = await get<{ isGitRepository?: boolean }>(directory, 'check', 'check git repository');
    return Boolean(answer.isGitRepository);
  }),
  getGitStatus: (directory, options) => (options?.mode ? lightStatuses : statuses).read(cacheKey(directory), () =>
    get(directory, 'status', 'get git status', { mode: options?.mode })),
  getGitDiff: (directory, { path, staged, contextLines, source = staged ? 'staged' : 'unstaged' }) =>
    get(directory, 'diff', 'get git diff', { path, source, staged: source === 'staged' ? 'true' : undefined, context: contextLines }),
  getGitFileDiff: (directory, { path, staged }) =>
    get(directory, 'file-diff', 'get git file diff', { path, staged: staged ? 'true' : undefined }),
  getGitRangeDiff: (directory, { base, head, path, contextLines }) =>
    get(directory, 'range-diff', 'get git range diff', { base, head, path: path || undefined, context: contextLines }),
  getGitBranches: (directory) => get(directory, 'branches', 'get branches'),
  getGitLog: (directory, { maxCount, from, to, file, all } = {}) =>
    get(directory, 'log', 'get git log', { maxCount, from, to, file, all: all ? 'true' : undefined }),
  getCommitFiles: (directory, hash) => get(directory, 'commit-files', 'get commit files', { hash }),
  getCommitFileDiff: (directory, hash, path, isBinary) =>
    get(directory, 'commit-file-diff', 'get commit file diff', { hash, path, binary: isBinary ? 'true' : undefined }),
  getRemotes: (directory) => get(directory, 'remotes', 'get remotes'),
  getConflictDetails: (directory) => get(directory, 'conflict-details', 'get conflict details'),

  revertGitFile: async (directory, path, options) => {
    await change('POST', directory, 'revert', 'revert git changes', { path, scope: options?.scope });
  },
  stageGitFile: (directory, path) => changeIndex(directory, 'stage', [path]),
  stageGitFiles: (directory, paths) => changeIndex(directory, 'stage', paths),
  unstageGitFile: (directory, path) => changeIndex(directory, 'unstage', [path]),
  unstageGitFiles: (directory, paths) => changeIndex(directory, 'unstage', paths),
  createGitCommit: (directory, message, { addAll = false, files, stageFiles } = {}) =>
    change('POST', directory, 'commit', 'create commit', { message, addAll, files, stageFiles }),

  gitPush: (directory, options = {}) => change('POST', directory, 'push', 'push', options),
  gitPull: (directory, options = {}) => change('POST', directory, 'pull', 'pull', options),
  gitFetch: (directory, options = {}) => change('POST', directory, 'fetch', 'fetch', options),

  checkoutBranch: (directory, branch, options) => change('POST', directory, 'checkout', 'checkout branch', { branch, ...options }),
  createBranch: (directory, name, startPoint) => change('POST', directory, 'branches', 'create branch', { name, startPoint }),
  renameBranch: (directory, oldName, newName) => change('PUT', directory, 'branches/rename', 'rename branch', { oldName, newName }),
  checkoutCommit: (directory, hash) => change('POST', directory, 'checkout-commit', 'checkout commit', { hash }),
  cherryPick: (directory, hash) => change('POST', directory, 'cherry-pick', 'cherry-pick', { hash }),
  revertCommit: (directory, hash) => change('POST', directory, 'revert-commit', 'revert commit', { hash }),
  resetToCommit: (directory, hash, mode, force) => change('POST', directory, 'reset-to-commit', 'reset', { hash, mode, force }),

  merge: (directory, options) => change('POST', directory, 'merge', 'merge', options),
  abortMerge: (directory) => change('POST', directory, 'merge/abort', 'abort merge'),
  continueMerge: (directory) => change('POST', directory, 'merge/continue', 'continue merge'),
  rebase: (directory, options) => change('POST', directory, 'rebase', 'rebase', options),
  abortRebase: (directory) => change('POST', directory, 'rebase/abort', 'abort rebase'),
  continueRebase: (directory) => change('POST', directory, 'rebase/continue', 'continue rebase'),

  listGitStashes: (directory) => get(directory, 'stashes', 'list stashes'),
  countGitStashFiles: (directory, refs) => request('POST', directory, 'stashes/file-counts', 'count stash files', { body: { refs } }),
  stashGitChanges: (directory, options = {}) => change('POST', directory, 'stash', 'stash changes', options),
  applyGitStash: (directory, options) => change('POST', directory, 'stash/apply', 'apply stash', options),
  popGitStash: (directory, options) => change('POST', directory, 'stash/pop', 'pop stash', options),
  dropGitStash: (directory, options) => change('POST', directory, 'stash/drop', 'drop stash', options),
  stash: (directory, options) => change('POST', directory, 'stash', 'stash changes', { message: options?.message }),
  stashPop: (directory) => change('POST', directory, 'stash/pop', 'pop stash', { ref: 'stash@{0}' }),

  listGitWorktrees: (directory) => worktrees.read(cacheKey(directory), async () => {
    const answer = await get<{ worktrees?: GitWorktree[] }>(directory, 'worktrees', 'list git worktrees');
    if (!Array.isArray(answer.worktrees)) throw new Error('Git worktree response is invalid');
    return answer.worktrees;
  }),
  validateGitWorktree: (directory, input) =>
    request('POST', directory, 'worktrees/validate', 'validate git worktree', { body: input }),
  createGitWorktree: (directory, input) => changeWorktrees('POST', directory, 'create git worktree', input as { directory?: string }),
  deleteGitWorktree: (directory, input) => changeWorktrees('DELETE', directory, 'close git worktree', input),
  getGitWorktreeBootstrapStatus: (directory) =>
    get(directory, 'worktrees/bootstrap-status', 'get git worktree bootstrap status'),
};
