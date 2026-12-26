import { errorMessage } from '@/lib/errorMessage';
import { describeSandboxSendError } from '@/lib/pi/sandboxText';
import { getRuntimeKey } from '@/lib/runtime-switch';

/** What every cached answer carries beside its data. The data stays when a later read fails. */
export interface CacheEntry {
  status: 'loading' | 'ready' | 'error';
  error: string | null;
  loadedAt: number;
}

export const EMPTY_ENTRY: CacheEntry = { status: 'loading', error: null, loadedAt: 0 };

interface ServerRun {
  runtimeKey: string;
  /** False once the app moved to another server: the answer is not for it. */
  isCurrent: () => boolean;
}

interface CacheRead<E extends CacheEntry, Answer> {
  key: string;
  /** The entry before its first read. */
  empty: E;
  get: () => E | undefined;
  put: (entry: E) => void;
  read: (runtimeKey: string) => Promise<Answer>;
  /** What the answer changes. `overtakenBy` holds the keys written since the read began. */
  merge: (answer: Answer, current: E, overtakenBy: string[]) => Partial<E>;
  /** Extra entry fields recorded when `read` rejects. */
  onError?: (error: unknown) => Partial<E>;
  maxAgeMs: number;
  force?: boolean;
}

/**
 * The bookkeeping of a store that mirrors server data: one read per key at a
 * time, answers from an earlier server dropped, and writes numbered so a read
 * that began before one does not undo it.
 */
export const createServerCache = () => {
  let generation = 0;
  let writeCount = 0;
  const running = new Map<string, Promise<void>>();
  const lastWrite = new Map<string, number>();

  const run = (): ServerRun => {
    const startedIn = generation;
    const runtimeKey = getRuntimeKey();
    return { runtimeKey, isCurrent: () => startedIn === generation && getRuntimeKey() === runtimeKey };
  };

  const once = (key: string, work: (server: ServerRun) => Promise<void>): Promise<void> => {
    const existing = running.get(key);
    if (existing) return existing;
    const request = work(run()).finally(() => {
      if (running.get(key) === request) running.delete(key);
    });
    running.set(key, request);
    return request;
  };

  return {
    run,
    once,
    /** Resolves when no read of `key` is running. A read begun now has every earlier write. */
    settled: async (key: string) => { await running.get(key); },
    /** Note a write to `key`; the number names it for `isLatestWrite`. */
    noteWrite: (key: string): number => {
      writeCount += 1;
      lastWrite.set(key, writeCount);
      return writeCount;
    },
    isLatestWrite: (key: string, write: number) => lastWrite.get(key) === write,
    /** Read one entry unless it is fresh. A failure keeps its data and says so. */
    load: <E extends CacheEntry, Answer>({ key, empty, get, put, read, merge, onError, maxAgeMs, force }: CacheRead<E, Answer>): Promise<void> => {
      const entry = get();
      if (!force && entry?.status === 'ready' && Date.now() - entry.loadedAt < maxAgeMs) return Promise.resolve();
      return once(key, async ({ runtimeKey, isCurrent }) => {
        const writesBefore = writeCount;
        const now = () => get() ?? empty;
        put({ ...now(), status: 'loading', error: null });
        try {
          const answer = await read(runtimeKey);
          if (!isCurrent()) return;
          const overtakenBy = [...lastWrite].flatMap(([written, write]) => (write > writesBefore ? [written] : []));
          put({ ...now(), status: 'ready', error: null, loadedAt: Date.now(), ...merge(answer, now(), overtakenBy) });
        } catch (error) {
          if (isCurrent()) {
            put({
              ...now(),
              status: 'error',
              error: describeSandboxSendError(error) ?? errorMessage(error, 'Could not reach the server.'),
              ...onError?.(error),
            });
          }
        }
      });
    },
    reset: () => {
      generation += 1;
      running.clear();
      lastWrite.clear();
    },
  };
};

/** `pending` with one key marked or cleared. */
export const withPending = (pending: Record<string, true>, key: string, on: boolean): Record<string, true> => {
  const next = { ...pending };
  if (on) next[key] = true;
  else delete next[key];
  return next;
};
