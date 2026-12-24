import type { GitAPI as RuntimeGitAPI, GitBranch, GitRemote, GitStatus } from '@/lib/api/types';

/** The part of the git API the store reads. */
export type GitAPI = Pick<RuntimeGitAPI, 'checkIsGitRepository' | 'getGitStatus' | 'getGitBranches' | 'getGitFileDiff' | 'getRemotes'>;

export interface DirectoryGitState {
  isGitRepo: boolean | null;
  status: GitStatus | null;
  branches: GitBranch | null;
  remotes: GitRemote[] | null;
  diffCache: Map<string, { original: string; modified: string; fetchedAt: number; isBinary?: boolean }>;
  lastRepoCheckAt: number;
  lastStatusFetch: number;
  lastBranchesFetch: number;
  lastRemotesFetch: number;
  isLoadingStatus: boolean;
  /** Why the last read of the status failed. */
  statusError: string | null;
}

export const createEmptyDirectoryState = (): DirectoryGitState => ({
  isGitRepo: null,
  status: null,
  branches: null,
  remotes: null,
  diffCache: new Map(),
  lastRepoCheckAt: 0,
  lastStatusFetch: 0,
  lastBranchesFetch: 0,
  lastRemotesFetch: 0,
  isLoadingStatus: false,
  statusError: null,
});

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
  /** Reads the status after files changed. A status already on its way may miss the change, so another one follows it. */
  rereadStatus: (directory: string, git: GitAPI, changedPaths?: string[]) => Promise<void>;
  /** Reads the status unless a recent one is here. */
  ensureStatus: (directory: string, git: GitAPI) => Promise<void>;
  /** Reads everything the Git panel shows that is missing or old. */
  ensureAll: (directory: string, git: GitAPI) => Promise<void>;

  /** Shows files as staged or unstaged before Git confirms. Returns the status to restore if it fails. */
  moveStatusPathsOptimistically: (directory: string, paths: string[], direction: 'stage' | 'unstage') => GitStatus | null;
  restoreStatus: (directory: string, status: GitStatus | null) => void;
  /** Drops a running status request: it may answer from before a change just made. */
  dropRunningStatus: (directory: string) => void;

  setDiff: (directory: string, filePath: string, diff: { original: string; modified: string; isBinary?: boolean }, expectedRuntimeKey?: string) => void;
  clearDiffCache: (directory: string, filePaths?: string[]) => void;
  prefetchDiffs: (directory: string, git: GitAPI, filePaths: string[], options?: { maxFiles?: number }) => Promise<void>;
}
