import { useSyncExternalStore } from 'react';
import type { GitHubAPIError, GitHubErrorBody } from '@/lib/api/types';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { errorMessage } from '@/lib/errorMessage';

/**
 * What the GitHub stores have read, one entry per key.
 *
 * - Last-known-first: `ensure` answers with cached data and reads again behind it.
 * - Callers asking for a key that is already being read share that read.
 * - A read overtaken by a write, a removal or a reset never lands.
 * - A failed read keeps the data it could not replace, marked stale with the error.
 *
 * Keys come from `buildGitHubResourceKey`, so the same repo on two servers has two entries. At most `maxEntries` are
 * kept; the least recently used one that nobody watches or loads goes first.
 *
 * Entries live outside React state and every change notifies that key's subscribers only, so a load settling for one
 * pull request never re-renders another one or another repo's list.
 */
export type GitHubResourceEntry<TData> = {
  data: TData | null;
  fetchedAt: number | null;
  isLoading: boolean;
  /** True when `data` is last-known-good served after a failed refresh. */
  stale: boolean;
  error: GitHubErrorBody | null;
};

export const buildGitHubResourceKey = (parts: Array<string | number | undefined>): string =>
  [getRuntimeKey(), ...parts.map((part) => part ?? '')].join('\n');

export const toGitHubError = (error: unknown, fallback = 'GitHub request failed'): GitHubErrorBody => {
  const body = (error as GitHubAPIError | null)?.body;
  if (body && typeof body.kind === 'string') return body;
  return { kind: 'failed', message: errorMessage(error, fallback) };
};

const EMPTY_ENTRY = { data: null, fetchedAt: null, isLoading: false, stale: false, error: null };

/** Comfortably above two collections per repo in scope plus detail entries. */
const DEFAULT_MAX_ENTRIES = 200;

export const createKeyedAsyncResource = <TData>({ maxEntries = DEFAULT_MAX_ENTRIES } = {}) => {
  type Entry = GitHubResourceEntry<TData>;
  /** Oldest use first: using an entry moves it to the end. */
  const entries = new Map<string, Entry>();
  const inFlight = new Map<string, Promise<Entry>>();
  const listeners = new Map<string, Set<() => void>>();

  const getEntry = (key: string): Entry | null => {
    const entry = entries.get(key);
    if (!entry) return null;
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  };

  const notify = (key: string): void => {
    for (const listener of [...listeners.get(key) ?? []]) listener();
  };

  const evict = (): void => {
    for (const key of [...entries.keys()]) {
      if (entries.size <= maxEntries) return;
      if (!inFlight.has(key) && !listeners.has(key)) entries.delete(key);
    }
  };

  const patch = (key: string, changes: Partial<Entry>): Entry => {
    const entry = { ...EMPTY_ENTRY, ...entries.get(key), ...changes };
    entries.delete(key);
    entries.set(key, entry);
    // Later, so a page that reads many entries at once is swept once.
    if (entries.size > maxEntries) queueMicrotask(evict);
    notify(key);
    return entry;
  };

  /** Puts data in place of whatever is there or on its way. */
  const write = (key: string, data: TData): Entry => {
    inFlight.delete(key);
    return patch(key, { data, fetchedAt: Date.now(), isLoading: false, stale: false, error: null });
  };

  const refresh = (key: string, loader: () => Promise<TData>): Promise<Entry> => {
    const existing = inFlight.get(key);
    if (existing) return existing;
    patch(key, { isLoading: true });
    // Async, so a loader that throws at once fails like one that rejects.
    const request = (async () => loader())();
    const task: Promise<Entry> = request.then(
      (data) => ({ data, fetchedAt: Date.now(), stale: false, error: null }),
      (error) => ({ stale: entries.get(key)?.data != null, error: toGitHubError(error) }),
    ).then((outcome) => {
      if (inFlight.get(key) !== task) return entries.get(key) ?? { ...EMPTY_ENTRY, ...outcome };
      inFlight.delete(key);
      return patch(key, { ...outcome, isLoading: false });
    });
    inFlight.set(key, task);
    return task;
  };

  const remove = (key: string): void => {
    entries.delete(key);
    inFlight.delete(key);
    notify(key);
  };

  const appending = new Map<string, Promise<Entry | null>>();

  return {
    getEntry,
    keys: () => [...entries.keys()],
    write,
    refresh,
    remove,

    subscribe: (key: string, listener: () => void): (() => void) => {
      const keyListeners = listeners.get(key) ?? new Set();
      listeners.set(key, keyListeners.add(listener));
      return () => {
        keyListeners.delete(listener);
        if (keyListeners.size === 0 && listeners.get(key) === keyListeners) listeners.delete(key);
      };
    },

    ensure: (key: string, loader: () => Promise<TData>): Promise<Entry> => {
      const cached = inFlight.has(key) ? null : getEntry(key);
      const loading = refresh(key, loader);
      return cached?.data != null ? Promise.resolve(entries.get(key) ?? cached) : loading;
    },

    /**
     * Reads the page after the last one and appends it. A failed page keeps the loaded ones and the cursor for a retry,
     * with the error on the entry; a page that a refresh overtook is dropped with the list it continued.
     */
    loadMore: async (
      key: string,
      loadPage: (cursor: string) => Promise<TData>,
      append: (current: TData, page: TData) => TData,
    ): Promise<Entry | null> => {
      const before = getEntry(key);
      const cursor = (before?.data as { nextCursor?: string | null } | null)?.nextCursor;
      if (!cursor || before?.isLoading) return before;
      const existing = appending.get(key);
      if (existing) return existing;
      const task = loadPage(cursor).then((page) => {
        const current = entries.get(key);
        return current?.data && !current.isLoading ? write(key, append(current.data, page)) : current ?? null;
      }, (error) => (
        entries.get(key)?.data ? patch(key, { stale: true, error: toGitHubError(error) }) : getEntry(key)
      )).finally(() => { if (appending.get(key) === task) appending.delete(key); });
      appending.set(key, task);
      return task;
    },

    /** Makes the next freshness check read again; fetches nothing now. */
    markStale: (key: string): void => {
      const entry = entries.get(key);
      if (entry?.data && !entry.stale) patch(key, { stale: true });
    },

    reset: (): void => {
      const keys = [...entries.keys()];
      entries.clear();
      inFlight.clear();
      appending.clear();
      keys.forEach(notify);
    },
  };
};

type KeyedAsyncResource<TData> = ReturnType<typeof createKeyedAsyncResource<TData>>;

/** Re-renders only when this key's entry changes. */
export const useKeyedResourceEntry = <TData>(
  resource: KeyedAsyncResource<TData>,
  key: string | null,
): GitHubResourceEntry<TData> | null => useSyncExternalStore(
  (onChange) => (key ? resource.subscribe(key, onChange) : () => {}),
  () => (key ? resource.getEntry(key) : null),
);
