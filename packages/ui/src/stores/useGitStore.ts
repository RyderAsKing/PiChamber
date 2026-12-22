import React from 'react';
import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import type { GitLogResponse } from '@/lib/api/types';
import { useThrottledStore } from '@/hooks/useThrottledStore';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { type DirectoryGitState, type GitStore, createEmptyDirectoryState } from './git/gitStoreTypes';
import { seedDirectoriesFromBranchCache, writeCachedBranches } from './git/gitBranchCache';
import { evictOldDiffs, isDiffTooLargeToCache } from './git/gitDiffCache';
import { changedPaths, moveFiles } from './git/gitStatusFiles';
import { resetGitRequests, shareRequest, supersedeRequests, watchRequests } from './git/gitRequests';

const REPO_CHECK_STALE_MS = 60_000;
const STATUS_STALE_MS = 5_000;
// Opening the Git panel again soon after leaving it sends no request.
const PANEL_STATUS_STALE_MS = 15_000;
const LOG_STALE_MS = 30_000;
const BRANCHES_STALE_MS = 60_000;
// Remotes only change when someone edits them.
const REMOTES_STALE_MS = 5 * 60_000;
const LOG_QUERIES_KEPT = 10;
const PREFETCH_MAX_FILES = 40;
const PREFETCH_AT_ONCE = 2;
const PREFETCH_TIMEOUT_MS = 15_000;
// A larger diff loads when someone opens it.
const PREFETCH_MAX_LINES = 500;

const isOlderThan = (fetchedAt: number, ms: number) => Date.now() - fetchedAt >= ms;

export const useGitStore = create<GitStore>()(
  devtools(
    (set, get) => {
      const stateOf = (directory: string) => get().directories.get(directory) ?? createEmptyDirectoryState();
      const update = (directory: string, change: Partial<DirectoryGitState>) => {
        set({ directories: new Map(get().directories).set(directory, { ...stateOf(directory), ...change }) });
      };

      return {
        runtimeKey: getRuntimeKey(),
        directories: seedDirectoriesFromBranchCache(getRuntimeKey()),
        activeDirectory: null,

        resetForRuntimeSwitch: (runtimeKey) => {
          resetGitRequests(runtimeKey);
          set({ runtimeKey, directories: seedDirectoriesFromBranchCache(runtimeKey), activeDirectory: null });
        },

        setActiveDirectory: (directory) => {
          const { activeDirectory, directories } = get();
          if (activeDirectory === directory) return;
          if (activeDirectory) supersedeRequests(activeDirectory, 'prefetch');
          set({ activeDirectory: directory });
          if (directory && !directories.has(directory)) update(directory, {});
        },

        fetchStatus: (directory, git, { silent = false } = {}) => shareRequest(directory, 'status', async (isCurrent) => {
          if (!silent) update(directory, { isLoadingStatus: true });
          try {
            const { isGitRepo, lastRepoCheckAt } = stateOf(directory);
            if (isGitRepo !== true || isOlderThan(lastRepoCheckAt, REPO_CHECK_STALE_MS)) {
              const isRepository = await git.checkIsGitRepository(directory);
              if (!isCurrent()) return;
              const now = Date.now();
              update(directory, { isGitRepo: isRepository, lastRepoCheckAt: now, ...(isRepository ? {} : { status: null, lastStatusFetch: now }) });
              if (!isRepository) return;
            }

            const status = await git.getGitStatus(directory);
            if (!isCurrent()) return;
            const before = stateOf(directory);
            const lastStatusFetch = Date.now();
            // Keep the same object while nothing changed, so nothing renders again.
            if (JSON.stringify(before.status) === JSON.stringify(status)) {
              update(directory, { lastStatusFetch });
              return;
            }
            const changed = changedPaths(before.status, status);
            const diffCache = new Map(before.diffCache);
            for (const path of changed) diffCache.delete(path);
            if (changed.length > 0) supersedeRequests(directory, 'diffs');
            update(directory, { status, diffCache, lastStatusFetch });
          } catch (error) {
            console.error('Failed to fetch git status:', error);
          } finally {
            if (isCurrent() && stateOf(directory).isLoadingStatus) update(directory, { isLoadingStatus: false });
          }
        }),

        dropRunningStatus: (directory) => {
          supersedeRequests(directory, 'status');
          if (get().directories.get(directory)?.isLoadingStatus) update(directory, { isLoadingStatus: false });
        },

        moveStatusPathsOptimistically: (directory, paths, direction) => {
          const { status } = stateOf(directory);
          if (!status) return null;
          const next = moveFiles(status, paths, direction);
          if (next !== status) get().restoreStatus(directory, next);
          return status;
        },

        restoreStatus: (directory, status) => {
          if (!get().directories.has(directory)) return;
          get().dropRunningStatus(directory);
          update(directory, { status });
        },

        fetchBranches: (directory, git) => shareRequest(directory, 'branches', async (isCurrent) => {
          try {
            const branches = await git.getGitBranches(directory);
            if (!isCurrent()) return;
            update(directory, { branches, lastBranchesFetch: Date.now() });
            writeCachedBranches(get().runtimeKey, directory, branches);
          } catch (error) {
            console.error('Failed to fetch git branches:', error);
          }
        }),

        fetchLog: (directory, git, maxCount = stateOf(directory).logMaxCount, { silent = false } = {}) => shareRequest(directory, 'log', async (isCurrent) => {
          if (!silent) update(directory, { isLoadingLog: true });
          try {
            const log = await git.getGitLog(directory, { maxCount });
            if (isCurrent()) update(directory, { log, logMaxCount: maxCount, lastLogFetch: Date.now() });
          } catch (error) {
            console.error('Failed to fetch git log:', error);
          } finally {
            if (isCurrent() && stateOf(directory).isLoadingLog) update(directory, { isLoadingLog: false });
          }
        }, String(maxCount)),

        setLogMaxCount: (directory, logMaxCount) => update(directory, { logMaxCount }),

        fetchLogQuery: async (directory, git, { from, to, all, file, maxCount }, { force = false } = {}) => {
          const query = { maxCount, from, to, all, file };
          const key = JSON.stringify(query);
          const cached = stateOf(directory).logQueryCache.get(key);
          if (!force && cached && !isOlderThan(cached.fetchedAt, LOG_STALE_MS)) return cached.log;
          return shareRequest<GitLogResponse | null>(directory, `log-query:${key}`, async (isCurrent) => {
            try {
              const log = await git.getGitLog(directory, query);
              if (!isCurrent()) return cached?.log ?? null;
              const logQueryCache = new Map(stateOf(directory).logQueryCache);
              // Written last, so the first one is the oldest.
              logQueryCache.delete(key);
              logQueryCache.set(key, { log, fetchedAt: Date.now() });
              for (const oldest of [...logQueryCache.keys()].slice(0, -LOG_QUERIES_KEPT)) logQueryCache.delete(oldest);
              update(directory, { logQueryCache });
              return log;
            } catch (error) {
              console.error('Failed to fetch git log query:', error);
              return cached?.log ?? null;
            }
          });
        },

        ensureStatus: async (directory, git) => {
          const { status, lastStatusFetch } = stateOf(directory);
          if (!status || isOlderThan(lastStatusFetch, STATUS_STALE_MS)) await get().fetchStatus(directory, git, { silent: Boolean(status) });
        },

        ensureAll: (directory, git) => shareRequest(directory, 'ensure', async () => {
          const { status, lastStatusFetch } = stateOf(directory);
          if (!status || isOlderThan(lastStatusFetch, PANEL_STATUS_STALE_MS)) await get().fetchStatus(directory, git, { silent: Boolean(status) });

          const state = stateOf(directory);
          if (!state.isGitRepo) return;
          await Promise.all([
            (!state.branches || isOlderThan(state.lastBranchesFetch, BRANCHES_STALE_MS)) && get().fetchBranches(directory, git),
            (!state.log || isOlderThan(state.lastLogFetch, LOG_STALE_MS)) && get().fetchLog(directory, git, undefined, { silent: Boolean(state.log) }),
            (!state.remotes || isOlderThan(state.lastRemotesFetch, REMOTES_STALE_MS)) && shareRequest(directory, 'remotes', async (isCurrent) => {
              try {
                const remotes = await git.getRemotes(directory);
                if (isCurrent()) update(directory, { remotes, lastRemotesFetch: Date.now() });
              } catch (error) {
                console.error('Failed to fetch git remotes:', error);
              }
            }),
          ]);
        }),

        setDiff: (directory, filePath, diff, expectedRuntimeKey) => {
          if (expectedRuntimeKey && expectedRuntimeKey !== get().runtimeKey) return;
          if (isDiffTooLargeToCache(diff)) return;
          const diffCache = new Map(stateOf(directory).diffCache);
          diffCache.delete(filePath);
          diffCache.set(filePath, { ...diff, fetchedAt: Date.now() });
          set({ directories: evictOldDiffs(new Map(get().directories).set(directory, { ...stateOf(directory), diffCache }), directory) });
        },

        clearDiffCache: (directory, filePaths) => {
          supersedeRequests(directory, 'diffs');
          const { diffCache } = stateOf(directory);
          const kept = new Map([...diffCache].filter(([path]) => filePaths && !filePaths.includes(path)));
          if (kept.size !== diffCache.size) update(directory, { diffCache: kept });
        },

        prefetchDiffs: async (directory, git, filePaths, { maxFiles = PREFETCH_MAX_FILES } = {}) => {
          supersedeRequests(directory, 'prefetch');
          if (typeof document !== 'undefined' && document.hidden) return;
          const isWanted = watchRequests(directory, 'prefetch');
          const { status, diffCache } = stateOf(directory);
          const changed = new Set(status?.files.map((file) => file.path));
          const queue = [...new Set(filePaths)].filter((path) => {
            const { insertions = 0, deletions = 0 } = status?.diffStats?.[path] ?? {};
            return changed.has(path) && !diffCache.has(path) && insertions + deletions <= PREFETCH_MAX_LINES;
          }).slice(0, maxFiles);

          const work = async () => {
            for (let path = queue.shift(); path !== undefined && isWanted(); path = queue.shift()) {
              const filePath = path;
              if (stateOf(directory).diffCache.has(filePath)) continue;
              const isUnchanged = watchRequests(directory, 'diffs');
              let timeout: ReturnType<typeof setTimeout> | undefined;
              try {
                const { original, modified, isBinary } = await Promise.race([
                  git.getGitFileDiff(directory, { path: filePath }),
                  new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Timed out')), PREFETCH_TIMEOUT_MS); }),
                ]);
                if (isUnchanged()) get().setDiff(directory, filePath, { original: original ?? '', modified: modified ?? '', isBinary });
              } catch {
                // It loads again when someone opens the file.
              } finally {
                clearTimeout(timeout);
              }
            }
          };
          await Promise.all(Array.from({ length: PREFETCH_AT_ONCE }, work));
        },
      };
    },
    { name: 'git-store' }
  )
);

const useDirectory = <T,>(directory: string | null, read: (state: DirectoryGitState) => T, missing: T): T =>
  useGitStore((store) => {
    const state = directory ? store.directories.get(directory) : undefined;
    return state ? read(state) : missing;
  });

export const useGitStatus = (directory: string | null) => useDirectory(directory, (state) => state.status, null);
export const useGitBranches = (directory: string | null) => useDirectory(directory, (state) => state.branches, null);
export const useGitLog = (directory: string | null) => useDirectory(directory, (state) => state.log, null);
export const useGitRemotes = (directory: string | null) => useDirectory(directory, (state) => state.remotes, null);
export const useIsGitRepo = (directory: string | null) => useDirectory(directory, (state) => state.isGitRepo, null);
export const useGitBranchLabel = (directory: string | null) => useDirectory(directory, (state) => state.status?.current?.trim() ?? null, null);
export const useGitLoadingStatus = (directory: string | null) => useDirectory(directory, (state) => state.isLoadingStatus, false);
export const useGitLoadingLog = (directory: string | null) => useDirectory(directory, (state) => state.isLoadingLog, false);

const allBranchesCacheRef = { current: new Map<string, string>() };
const EMPTY_BRANCHES = new Map<string, string>();

/** Every loaded directory's branch. A directory without one is left out. */
const selectAllBranches = (state: GitStore): Map<string, string> => {
  const prev = allBranchesCacheRef.current;
  let count = 0;
  let same = true;
  for (const [dir, dirState] of state.directories) {
    const branch = dirState.status?.current;
    if (!branch) continue;
    count += 1;
    if (prev.get(dir) !== branch) { same = false; break; }
  }
  if (same && count === prev.size) return prev;
  const result = new Map<string, string>();
  for (const [dir, dirState] of state.directories) {
    const branch = dirState.status?.current;
    if (branch) result.set(dir, branch);
  }
  allBranchesCacheRef.current = result;
  return result;
};
const selectNoBranches = () => EMPTY_BRANCHES;

// Startup and background polls report one folder at a time; both map hooks
// below feed whole lists, so they take a burst of reports as one render.
export const useGitAllBranches = (enabled = true) => (
  useThrottledStore(useGitStore, enabled ? selectAllBranches : selectNoBranches)
);

export const useGitRepoStatusMap = (directories: string[]) => {
  const selector = React.useMemo(() => {
    let prev = new Map<string, { isGitRepo: boolean | null; branch: string | null }>();
    return (state: GitStore) => {
      let same = prev.size === directories.length;
      if (same) {
        for (const dir of directories) {
          const d = state.directories.get(dir);
          const pv = prev.get(dir);
          if (!pv || (d?.isGitRepo ?? null) !== pv.isGitRepo || (d?.status?.current ?? null) !== pv.branch) { same = false; break; }
        }
      }
      if (same) return prev;
      const result = new Map<string, { isGitRepo: boolean | null; branch: string | null }>();
      for (const dir of directories) {
        const d = state.directories.get(dir);
        result.set(dir, { isGitRepo: d?.isGitRepo ?? null, branch: d?.status?.current ?? null });
      }
      prev = result;
      return result;
    };
  }, [directories]);
  return useThrottledStore(useGitStore, selector);
};
