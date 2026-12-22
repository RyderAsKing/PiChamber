import type { GitAPI as RuntimeGitAPI, GitBranch, GitLogResponse, GitRemote, GitStatus } from '@/lib/api/types';

/** The part of the git API the store reads. */
export type GitAPI = Pick<RuntimeGitAPI, 'checkIsGitRepository' | 'getGitStatus' | 'getGitBranches' | 'getGitLog' | 'getGitFileDiff' | 'getRemotes'>;

export interface DirectoryGitState {
  isGitRepo: boolean | null;
  status: GitStatus | null;
  branches: GitBranch | null;
  log: GitLogResponse | null;
  remotes: GitRemote[] | null;
  /** Ranged and graph log queries by their options. */
  logQueryCache: Map<string, { log: GitLogResponse; fetchedAt: number }>;
  diffCache: Map<string, { original: string; modified: string; fetchedAt: number; isBinary?: boolean }>;
  logMaxCount: number;
  lastRepoCheckAt: number;
  lastStatusFetch: number;
  lastBranchesFetch: number;
  lastLogFetch: number;
  lastRemotesFetch: number;
  isLoadingStatus: boolean;
  isLoadingLog: boolean;
}

export const createEmptyDirectoryState = (): DirectoryGitState => ({
  isGitRepo: null,
  status: null,
  branches: null,
  log: null,
  remotes: null,
  logQueryCache: new Map(),
  diffCache: new Map(),
  logMaxCount: 25,
  lastRepoCheckAt: 0,
  lastStatusFetch: 0,
  lastBranchesFetch: 0,
  lastLogFetch: 0,
  lastRemotesFetch: 0,
  isLoadingStatus: false,
  isLoadingLog: false,
});

export interface GitLogQueryOptions {
  from?: string;
  to?: string;
  all?: boolean;
  file?: string;
  maxCount?: number;
}

/**
 * Requests of one kind for one folder are shared, an answer that a newer
 * request, a change, or a server switch overtook is dropped, and a failed
 * request leaves what was there.
 */
export interface GitStore {
  runtimeKey: string;
  directories: Map<string, DirectoryGitState>;
  activeDirectory: string | null;

  setActiveDirectory: (directory: string | null) => void;
  resetForRuntimeSwitch: (runtimeKey: string) => void;

  fetchStatus: (directory: string, git: GitAPI, options?: { silent?: boolean }) => Promise<void>;
  fetchBranches: (directory: string, git: GitAPI) => Promise<void>;
  fetchLog: (directory: string, git: GitAPI, maxCount?: number, options?: { silent?: boolean }) => Promise<void>;
  /** Reads the status unless a recent one is here. */
  ensureStatus: (directory: string, git: GitAPI) => Promise<void>;
  /** Reads everything the Git panel shows that is missing or old. */
  ensureAll: (directory: string, git: GitAPI) => Promise<void>;
  setLogMaxCount: (directory: string, maxCount: number) => void;
  /** Reads a part of the log, from the cache unless `force`; null when it cannot be read. */
  fetchLogQuery: (directory: string, git: GitAPI, query: GitLogQueryOptions, options?: { force?: boolean }) => Promise<GitLogResponse | null>;

  /** Shows files as staged or unstaged before Git confirms. Returns the status to restore if it fails. */
  moveStatusPathsOptimistically: (directory: string, paths: string[], direction: 'stage' | 'unstage') => GitStatus | null;
  restoreStatus: (directory: string, status: GitStatus | null) => void;
  /** Drops a running status request: it may answer from before a change just made. */
  dropRunningStatus: (directory: string) => void;

  setDiff: (directory: string, filePath: string, diff: { original: string; modified: string; isBinary?: boolean }, expectedRuntimeKey?: string) => void;
  clearDiffCache: (directory: string, filePaths?: string[]) => void;
  prefetchDiffs: (directory: string, git: GitAPI, filePaths: string[], options?: { maxFiles?: number }) => Promise<void>;
}
