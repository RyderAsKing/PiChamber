import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import type { GitHubAPI, GitHubStatus } from '@/lib/api/types';
import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';

const FRESH_MS = 60_000;
const FOCUS_REFRESH_THROTTLE_MS = 30_000;

type StatusState = {
  /** The last known status; a failed read keeps it. */
  status: GitHubStatus | null;
  fetchedAt: number | null;
  isLoading: boolean;
  /** Reads the status unless it is fresh; `force` reads it anyway. */
  refresh: (github?: GitHubAPI | null, options?: { force?: boolean }) => Promise<void>;
};

let inFlight: Promise<void> | null = null;
let lastFocusRefreshAt = 0;
let isWatchingFocus = false;

const watchFocus = (): void => {
  if (isWatchingFocus || typeof window === 'undefined') return;
  isWatchingFocus = true;
  const onFocus = () => {
    if (document.hidden || Date.now() - lastFocusRefreshAt < FOCUS_REFRESH_THROTTLE_MS) return;
    lastFocusRefreshAt = Date.now();
    void useGitHubStatusStore.getState().refresh(getRegisteredRuntimeAPIs()?.github);
  };
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onFocus);
};

export const useGitHubStatusStore = create<StatusState>()(
  devtools(
    (set, get) => ({
      status: null,
      fetchedAt: null,
      isLoading: false,

      refresh: async (github, options) => {
        watchFocus();
        const { status, fetchedAt } = get();
        if (!options?.force && status && fetchedAt && Date.now() - fetchedAt < FRESH_MS) return;
        if (inFlight || !github) return inFlight ?? undefined;

        set({ isLoading: true });
        const task: Promise<void> = github.status().then(
          (answer) => ({ status: answer, fetchedAt: Date.now() }),
          () => ({}),
        ).then((outcome) => {
          if (inFlight !== task) return;
          inFlight = null;
          set({ ...outcome, isLoading: false });
        });
        inFlight = task;
        return task;
      },
    }),
    { name: 'github-status-store' },
  ),
);

if (typeof window !== 'undefined') {
  subscribeRuntimeEndpointChanged(() => {
    inFlight = null;
    useGitHubStatusStore.setState({ status: null, fetchedAt: null, isLoading: false });
  });
}

/** Primary signed-in login across hosts, or null when unauthenticated. */
export const useGitHubLogin = (): string | null =>
  useGitHubStatusStore((state) => state.status?.hosts?.find((host) => host.authenticated)?.login ?? null);
