import React from 'react';
import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import type { GitHubAPI, GitHubChecksSummary, GitHubPullRequestSummary } from '@/lib/api/types';
import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { getRuntimeKey, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { normalizeDirectoryPathKey } from '@/lib/directoryPathKey';

/**
 * Pull request status of checked-out branches, for Git chips and sidebar badges.
 *
 * A branch is asked about when a row shows it and then on a timer: every minute while its checks run, every five
 * otherwise. Nothing is asked while the page is hidden; on return the overdue ones are read one after another. A failed
 * read keeps what was known.
 */
type PrStatusEntry = {
  pr: GitHubPullRequestSummary | null;
  checks: GitHubChecksSummary | null;
  defaultBranch?: string | null;
  skippedDefaultBranch?: boolean;
  /** Null until a read succeeds. */
  fetchedAt: number | null;
};

type PrStatusStore = {
  /** By `runtime\ndirectory\nbranch`, the longest unread first. */
  results: Record<string, PrStatusEntry>;
  /** `force` reads again although a read is running, and drops that one's answer. */
  refresh: (directory: string, branch: string, github: GitHubAPI, options?: { force?: boolean }) => Promise<void>;
  resetForRuntimeSwitch: () => void;
};

const CHECKS_RUNNING_POLL_MS = 60_000;
const POLL_MS = 5 * 60_000;
const MAX_ENTRIES = 100;

const inFlight = new Map<string, Promise<void>>();
const pollTimers = new Map<string, ReturnType<typeof setTimeout>>();

export const getGitHubPrStatusKey = (directory?: string | null, branch?: string | null): string => {
  const directoryKey = normalizeDirectoryPathKey((directory ?? '').trim());
  const branchName = (branch ?? '').trim();
  return directoryKey && branchName ? `${getRuntimeKey()}\n${directoryKey}\n${branchName}` : '';
};

const pollDelay = ({ pr, checks }: PrStatusEntry): number =>
  pr?.state === 'open' && checks?.state === 'pending' ? CHECKS_RUNNING_POLL_MS : POLL_MS;

const stopPolling = (key: string): void => {
  clearTimeout(pollTimers.get(key));
  pollTimers.delete(key);
};

const refreshKey = (key: string, github: GitHubAPI): Promise<void> => {
  const [, directory, branch] = key.split('\n');
  return useGitHubPrStatusStore.getState().refresh(directory, branch, github);
};

const schedulePoll = (key: string, github: GitHubAPI): void => {
  stopPolling(key);
  pollTimers.set(key, setTimeout(() => {
    if (document.hidden) schedulePoll(key, github);
    else void refreshKey(key, github);
  }, pollDelay(useGitHubPrStatusStore.getState().results[key])));
};

export const useGitHubPrStatusStore = create<PrStatusStore>()(
  devtools(
    (set, get) => ({
      results: {},

      refresh: (directory, branch, github, options) => {
        const key = getGitHubPrStatusKey(directory, branch);
        if (!key) return Promise.resolve();
        const running = inFlight.get(key);
        if (running && !options?.force) return running;

        const [, directoryKey, branchName] = key.split('\n');
        const task: Promise<void> = github.prStatus(directoryKey, branchName).then(
          ({ pr, checks, defaultBranch, skippedDefaultBranch, fetchedAt }): PrStatusEntry => ({
            pr: pr ?? null, checks: checks ?? null, defaultBranch, skippedDefaultBranch, fetchedAt: fetchedAt ?? Date.now(),
          }),
          () => get().results[key] ?? { pr: null, checks: null, fetchedAt: null },
        ).then((entry) => {
          if (inFlight.get(key) !== task) return;
          inFlight.delete(key);
          const results = { ...get().results };
          delete results[key];
          results[key] = entry;
          for (const oldest of Object.keys(results).slice(0, -MAX_ENTRIES)) {
            delete results[oldest];
            inFlight.delete(oldest);
            stopPolling(oldest);
          }
          set({ results });
          schedulePoll(key, github);
        });
        inFlight.set(key, task);
        return task;
      },

      resetForRuntimeSwitch: () => {
        inFlight.clear();
        for (const key of [...pollTimers.keys()]) stopPolling(key);
        set({ results: {} });
      },
    }),
    { name: 'github-pr-status-store' },
  ),
);

if (typeof window !== 'undefined') {
  subscribeRuntimeEndpointChanged(() => useGitHubPrStatusStore.getState().resetForRuntimeSwitch());
  document.addEventListener('visibilitychange', async () => {
    const github = getRegisteredRuntimeAPIs()?.github;
    if (!github || document.hidden) return;
    const overdue = Object.entries(useGitHubPrStatusStore.getState().results)
      .filter(([, entry]) => entry.fetchedAt && Date.now() - entry.fetchedAt >= pollDelay(entry));
    // One at a time: a window hidden for long would otherwise ask about every branch at once.
    for (const [key] of overdue) {
      if (document.hidden) return;
      await refreshKey(key, github);
    }
  });
}

let checksIndex: { results: PrStatusStore['results']; byUrl: Map<string, string | null> } | null = null;

/** Checks state by pull request URL (numbers repeat across repos), built once per `results` for all rows. */
export const selectPrChecksIndex = (results: PrStatusStore['results']): Map<string, string | null> => {
  if (checksIndex?.results === results) return checksIndex.byUrl;
  const byUrl = new Map<string, string | null>();
  for (const { pr, checks } of Object.values(results)) {
    if (pr?.url && !byUrl.has(pr.url)) byUrl.set(pr.url, checks?.state ?? null);
  }
  checksIndex = { results, byUrl };
  return byUrl;
};

type PrVisualSummary = {
  visualState: 'merged' | 'open' | 'blocked' | 'draft' | 'closed';
  number: number;
  mergeableState?: string | null;
  checksState?: string;
};

const toPrVisualSummary = ({ pr, checks }: PrStatusEntry): PrVisualSummary | null => {
  if (!pr) return null;
  const { number, mergeableState } = pr;
  const checksState = checks?.state;
  const isBlocked = mergeableState === 'dirty' || mergeableState === 'blocked' || checksState === 'failure';
  const visualState = pr.state === 'merged' || pr.state === 'closed' ? pr.state
    : pr.draft ? 'draft'
      : isBlocked ? 'blocked' : 'open';
  return { visualState, number, mergeableState, checksState };
};

export const usePrVisualSummary = (key?: string | null): PrVisualSummary | null => {
  // Most branches have no pull request; loading and rechecking those must not
  // re-render their rows.
  const entry = useGitHubPrStatusStore((state) => {
    const result = key ? state.results[key] : undefined;
    return result?.pr ? result : null;
  });
  return React.useMemo(() => entry && toPrVisualSummary(entry), [entry]);
};

/**
 * Asks about the branch a row shows, and again when a turn there ends: the agent may have pushed or opened a pull
 * request. The store keeps asking after that.
 */
export const useEnsureGitHubPrStatus = (directory: string | null, branch: string | null, isWorking = false): void => {
  React.useEffect(() => {
    const github = getRegisteredRuntimeAPIs()?.github;
    if (!github || !directory || !branch) return;
    const { results, refresh } = useGitHubPrStatusStore.getState();
    if (!isWorking || !results[getGitHubPrStatusKey(directory, branch)]) void refresh(directory, branch, github);
  }, [directory, branch, isWorking]);
};
