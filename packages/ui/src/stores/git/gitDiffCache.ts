import type { DirectoryGitState } from './gitStoreTypes';

const MAX_PER_DIRECTORY = 30;
const MAX_IN_ALL = 200;
const MAX_CHARACTERS = 20 * 1024 * 1024;

type CachedDiff = { original: string; modified: string; isBinary?: boolean };

export const isDiffTooLargeToCache = (diff: CachedDiff): boolean => sizeOf(diff) > MAX_CHARACTERS;
const sizeOf = ({ original, modified }: CachedDiff) => original.length + modified.length;

/** Drops the oldest diffs of `directory`, then of all of them, until they fit. */
export const evictOldDiffs = (directories: Map<string, DirectoryGitState>, directory: string): Map<string, DirectoryGitState> => {
  const next = new Map(directories);
  const drop = (owner: string, path: string) => {
    const state = next.get(owner);
    if (!state) return;
    const diffCache = new Map(state.diffCache);
    diffCache.delete(path);
    next.set(owner, { ...state, diffCache });
  };

  // A diff moves to the end when it is written, so the first is the oldest.
  const own = [...next.get(directory)?.diffCache.keys() ?? []];
  for (const path of own.slice(0, Math.max(0, own.length - MAX_PER_DIRECTORY))) drop(directory, path);

  const all = [...next].flatMap(([owner, state]) => [...state.diffCache].map(([path, diff]) => ({ owner, path, size: sizeOf(diff), fetchedAt: diff.fetchedAt })));
  let count = all.length;
  let size = all.reduce((total, diff) => total + diff.size, 0);
  if (count <= MAX_IN_ALL && size <= MAX_CHARACTERS) return next;
  for (const diff of all.sort((left, right) => left.fetchedAt - right.fetchedAt)) {
    if (count <= MAX_IN_ALL && size <= MAX_CHARACTERS) break;
    drop(diff.owner, diff.path);
    count -= 1;
    size -= diff.size;
  }
  return next;
};
