import { getRuntimeKey } from '@/lib/runtime-switch';

type Kind = 'status' | 'change' | 'branches' | 'remotes' | 'ensure' | 'diffs' | 'prefetch';

/** Bookkeeping that lets the store share running requests and drop answers that came too late. */
const newest = new Map<string, number>();
const running = new Map<string, Promise<unknown>>();
let server = getRuntimeKey();
let switches = 0;

const keyOf = (directory: string, kind: string) => JSON.stringify([getRuntimeKey(), directory, kind]);

export const resetGitRequests = (runtimeKey: string) => {
  switches += 1;
  server = runtimeKey;
  newest.clear();
  running.clear();
};

/** Whether nothing superseded this kind of request since now, and the server is still the same. */
export const watchRequests = (directory: string, kind: Kind): (() => boolean) => {
  const key = keyOf(directory, kind);
  const [startedAs, startedAfter] = [newest.get(key), switches];
  return () => keyOf(directory, kind) === key && getRuntimeKey() === server && switches === startedAfter && newest.get(key) === startedAs;
};

/** Drops the answers of running requests of this kind; the next request does not join them. */
export const supersedeRequests = (directory: string, kind: Kind): void => {
  const key = keyOf(directory, kind);
  newest.set(key, (newest.get(key) ?? 0) + 1);
  running.delete(key);
};

/** The running request of this kind, if there is one. */
export const runningRequest = (directory: string, kind: Kind) => running.get(keyOf(directory, kind));

/** Joins the running request of this kind, or starts one. */
export const shareRequest = <T>(
  directory: string,
  kind: Kind,
  start: (isCurrent: () => boolean) => Promise<T>,
): Promise<T> => {
  const key = keyOf(directory, kind);
  const joined = running.get(key) as Promise<T> | undefined;
  if (joined) return joined;
  supersedeRequests(directory, kind);
  const task = start(watchRequests(directory, kind)).finally(() => {
    if (running.get(key) === task) running.delete(key);
  });
  running.set(key, task);
  return task;
};
