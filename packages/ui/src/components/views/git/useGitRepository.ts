import React from 'react';
import type { GitStatus } from '@/lib/api/types';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { normalizePath } from '@/lib/pathNormalization';
import { sessionEvents } from '@/lib/sessionEvents';
import { useGitBranches, useGitLoadingStatus, useGitRemotes, useGitStatus, useGitStatusError, useGitStore, useIsGitRepo } from '@/stores/useGitStore';
import { describeBranches } from './baseBranch';
import { isStagedStatusFile, isWorkingStatusFile } from './gitStatusPredicates';

const describeFiles = (status: GitStatus | null) => {
  const files = [...status?.files ?? []].sort((a, b) => a.path.localeCompare(b.path));
  return { files, staged: files.filter(isStagedStatusFile), working: files.filter(isWorkingStatusFile) };
};

/** A folder's repository as the Git panel shows it, kept up to date while the panel is active. */
export function useGitRepository(directory: string, isActive: boolean) {
  const { git } = useRuntimeAPIs();
  const isGitRepo = useIsGitRepo(directory);
  const status = useGitStatus(directory);
  const branches = useGitBranches(directory);
  const storedRemotes = useGitRemotes(directory);
  const isLoading = useGitLoadingStatus(directory);
  const statusError = useGitStatusError(directory);

  React.useEffect(() => {
    if (!isActive) return;
    const store = useGitStore.getState();
    store.setActiveDirectory(directory);
    void store.ensureAll(directory, git);
    return sessionEvents.onGitRefreshHint(({ directory: changed, paths }) => {
      if (normalizePath(changed) !== normalizePath(directory)) return;
      void store.rereadStatus(directory, git, paths);
    });
  }, [directory, git, isActive]);

  /** Reads the repository again after something here changed it. */
  const refresh = React.useCallback(async () => {
    const { dropRunningStatus, fetchStatus, fetchBranches } = useGitStore.getState();
    // A status that was already on its way may be from before the change.
    dropRunningStatus(directory);
    await Promise.all([fetchStatus(directory, git), fetchBranches(directory, git)]);
  }, [directory, git]);

  return {
    git,
    directory,
    isGitRepo,
    status,
    isLoading,
    statusError,
    refresh,
    branchInfo: branches?.branches,
    ...React.useMemo(() => describeFiles(status), [status]),
    ...React.useMemo(() => describeBranches(branches, status, storedRemotes), [branches, status, storedRemotes]),
  };
}

export type GitRepository = ReturnType<typeof useGitRepository>;
