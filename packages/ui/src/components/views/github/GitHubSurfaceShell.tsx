import React from 'react';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import type { GitHubAPI } from '@/lib/api/types';
import { useGitHubScope, useGitHubScopeStore, useGitHubSelectedRepo } from '@/stores/useGitHubScopeStore';
import { useGitHubStatusStore } from '@/stores/useGitHubStatusStore';
import { GitHubListSkeleton } from './GitHubListPrimitives';
import { GitHubUnavailableState, toUnavailableInfo, type GitHubUnavailableInfo } from './GitHubUnavailableState';
import { RepositoryPicker, toPickerEntries } from './RepositoryPicker';

export type GitHubTarget = { directory: string; repo: string; github: GitHubAPI };

/**
 * Finds the repository a GitHub panel is about, or says why there is none.
 * The picker shows only when the project has more than one to choose from.
 */
export const GitHubSurfaceShell: React.FC<{ noun: string; children: (target: GitHubTarget) => React.ReactNode }> = ({ noun, children }) => {
  const directory = useEffectiveDirectory()?.trim() ?? '';
  const github = useRuntimeAPIs().github ?? null;
  const { scope, isLoading, error } = useGitHubScope(directory || null);
  const { ensureScope, refreshScope, setSelectedRepo } = useGitHubScopeStore.getState();
  const selectedRepo = useGitHubSelectedRepo(directory || null);
  const status = useGitHubStatusStore((state) => state.status);
  const refreshStatus = useGitHubStatusStore((state) => state.refresh);

  React.useEffect(() => {
    if (!directory || !github) return;
    void ensureScope(directory, github);
    void refreshStatus(github);
  }, [directory, github, ensureScope, refreshStatus]);

  if (!directory) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center">
        <p className="typography-ui text-muted-foreground">Open a project to browse {noun}.</p>
      </div>
    );
  }
  if (!github) {
    return <GitHubUnavailableState info={{ reason: 'failed', message: 'GitHub is not available in this runtime.' }} />;
  }

  const unavailable = (info: GitHubUnavailableInfo) => (
    <GitHubUnavailableState
      info={info}
      isRetrying={isLoading}
      onRetry={() => {
        void refreshScope(directory, github, { force: true });
        void refreshStatus(github, { force: true });
      }}
    />
  );
  if (!scope) return error ? unavailable(toUnavailableInfo(error)) : <GitHubListSkeleton label="Finding GitHub repositories" />;
  if (status?.installed === false) return unavailable({ reason: 'gh-missing' });

  const entries = toPickerEntries(scope.repositories);
  const selectable = entries.filter((entry) => entry.ref && !entry.disabledReason);
  if (selectable.length === 0) return unavailable({ reason: scope.topLevel ? 'not-github' : 'no-repository' });

  return (
    <div className="flex h-full flex-col">
      {selectable.length > 1 || !selectedRepo ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
          <RepositoryPicker entries={entries} value={selectedRepo} onChange={(ref) => setSelectedRepo(directory, ref)} />
        </div>
      ) : null}
      {selectedRepo ? (
        <div className="min-h-0 flex-1">{children({ repo: selectedRepo, directory, github })}</div>
      ) : (
        <div className="flex flex-col items-start gap-2 p-4">
          <div className="typography-ui-header text-foreground">Select a repository</div>
          <p className="typography-ui text-muted-foreground">This project has several. Pick one to browse.</p>
        </div>
      )}
    </div>
  );
};
