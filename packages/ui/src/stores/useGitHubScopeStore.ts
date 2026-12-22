import React from 'react';
import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import type { GitHubAPI, GitHubErrorBody, GitHubScope } from '@/lib/api/types';
import { subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { normalizeDirectoryPathKey } from '@/lib/directoryPathKey';
import { useUIStore } from '@/stores/useUIStore';
import { normalizeGitHubRepoRef } from '@/stores/ui/githubSelection';
import { toGitHubError } from './github/githubAsyncResource';

const FRESH_MS = 30_000;

/** A null scope with an error is a failed read; a scope with an error is the last known one. */
type GitHubScopeEntry = {
  scope: GitHubScope | null;
  fetchedAt: number | null;
  isLoading: boolean;
  error: GitHubErrorBody | null;
};

type ScopeStoreState = {
  /** By `normalizeDirectoryPathKey`. */
  entriesByDirectory: Record<string, GitHubScopeEntry>;
  /** Reads the scope unless it is fresh. */
  ensureScope: (directory: string, github?: GitHubAPI | null) => Promise<void>;
  /** `force` reads again although a read is running, and drops that one's answer. */
  refreshScope: (directory: string, github?: GitHubAPI | null, options?: { force?: boolean }) => Promise<void>;
  setSelectedRepo: (directory: string, repoRef: string) => void;
};

/** Stable selector fallback: a fresh object per call loops zustand's snapshot. */
const EMPTY_ENTRY: GitHubScopeEntry = Object.freeze({ scope: null, fetchedAt: null, isLoading: false, error: null });

const inFlight = new Map<string, Promise<void>>();

type ScopedRepository = GitHubScope['repositories'][number];

const selectableRef = ({ host, owner, repo, disabledReason }: ScopedRepository): string | null =>
  host && owner && repo && !disabledReason ? normalizeGitHubRepoRef(`${host}/${owner}/${repo}`) : null;

/** The saved pick while it can still be chosen, else the scope's default, the containing repo, or the first one. */
const resolveSelectedRepo = (scope: GitHubScope | null, saved: string | null): string | null => {
  if (!scope) return saved;
  const refs = scope.repositories.map(selectableRef);
  const containing = scope.repositories.find((entry) => entry.kind === 'containing' && selectableRef(entry));
  const candidates = [saved, scope.defaultSelection, containing && selectableRef(containing), refs.find(Boolean)];
  return candidates.find((ref) => ref && refs.includes(ref)) ?? null;
};

export const useGitHubScopeStore = create<ScopeStoreState>()(
  devtools(
    (set, get) => ({
      entriesByDirectory: {},

      ensureScope: async (directory, github) => {
        const { scope, fetchedAt } = get().entriesByDirectory[normalizeDirectoryPathKey(directory.trim())] ?? EMPTY_ENTRY;
        if (scope && fetchedAt && Date.now() - fetchedAt < FRESH_MS) return;
        await get().refreshScope(directory, github);
      },

      refreshScope: async (directory, github, options) => {
        const key = normalizeDirectoryPathKey(directory.trim());
        if (!key) return;
        const running = inFlight.get(key);
        if (running && !options?.force) return running;
        if (!github) return;

        const patch = (changes: Partial<GitHubScopeEntry>) => set(({ entriesByDirectory }) => ({
          entriesByDirectory: { ...entriesByDirectory, [key]: { ...(entriesByDirectory[key] ?? EMPTY_ENTRY), ...changes } },
        }));
        patch({ isLoading: true });
        const task: Promise<void> = github.scope(key).then(
          (scope): Partial<GitHubScopeEntry> => ({ scope, fetchedAt: Date.now(), error: null }),
          (error): Partial<GitHubScopeEntry> => ({ error: toGitHubError(error, 'GitHub scope check failed') }),
        ).then((outcome) => {
          if (inFlight.get(key) !== task) return;
          inFlight.delete(key);
          patch({ ...outcome, isLoading: false });
          if (!outcome.scope) return;
          // A saved pick that can no longer be chosen falls back now, so nothing renders a dead repo.
          const saved = useUIStore.getState().githubSelectedRepoByDirectory[key] ?? null;
          const resolved = resolveSelectedRepo(outcome.scope, saved);
          if (resolved !== saved) useUIStore.getState().setGitHubSelectedRepo(key, resolved);
        });
        inFlight.set(key, task);
        return task;
      },

      setSelectedRepo: (directory, repoRef) => {
        const key = normalizeDirectoryPathKey(directory.trim());
        const ref = normalizeGitHubRepoRef(repoRef);
        if (!key || !ref) return;
        // Only repos in scope are saved, so the server's allow-list is never probed with an arbitrary value.
        const scope = get().entriesByDirectory[key]?.scope;
        if (scope && !scope.repositories.some((entry) => selectableRef(entry) === ref)) return;
        useUIStore.getState().setGitHubSelectedRepo(key, ref);
      },
    }),
    { name: 'github-scope-store' },
  ),
);

if (typeof window !== 'undefined') {
  subscribeRuntimeEndpointChanged(() => {
    inFlight.clear();
    useGitHubScopeStore.setState({ entriesByDirectory: {} });
  });
}

export const useGitHubScope = (directory: string | null): GitHubScopeEntry => useGitHubScopeStore(
  (state) => (directory && state.entriesByDirectory[normalizeDirectoryPathKey(directory)]) || EMPTY_ENTRY,
);

/** Effective `host/owner/repo` selection for a directory (saved pick or scope default). */
export const useGitHubSelectedRepo = (directory: string | null): string | null => {
  const { scope } = useGitHubScope(directory);
  const saved = useUIStore(
    (state) => (directory && state.githubSelectedRepoByDirectory[normalizeDirectoryPathKey(directory)]) || null,
  );
  // Resolution walks the repo list, so it must not run on every unrelated store update.
  return React.useMemo(() => (directory ? resolveSelectedRepo(scope, saved) : null), [directory, scope, saved]);
};
