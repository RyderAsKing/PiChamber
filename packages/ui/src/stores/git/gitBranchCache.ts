import type { GitBranch } from '@/lib/api/types';
import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';
import { type DirectoryGitState, createEmptyDirectoryState } from './gitStoreTypes';

const STORAGE_KEY = 'oc.gitBranchCache.v2';
const MAX_SERVERS = 8;
const MAX_DIRECTORIES = 50;

type Servers = Record<string, { updatedAt: number; directories: Record<string, { branches: GitBranch; updatedAt: number }> }>;

const readServers = (): Servers => {
  try {
    const saved = JSON.parse(getDeferredSafeStorage().getItem(STORAGE_KEY) ?? 'null') as { version?: number; runtimes?: Servers } | null;
    return saved?.version === 2 && saved.runtimes && typeof saved.runtimes === 'object' ? saved.runtimes : {};
  } catch {
    return {};
  }
};

const newest = <T extends { updatedAt: number }>(entries: Record<string, T>, count: number): Record<string, T> =>
  Object.fromEntries(Object.entries(entries).sort(([, left], [, right]) => right.updatedAt - left.updatedAt).slice(0, count));

/** Remembers a folder's branches so the next launch can offer them at once. */
export const writeCachedBranches = (runtimeKey: string, directory: string, branches: GitBranch): void => {
  const updatedAt = Date.now();
  const servers = readServers();
  const directories = newest({ ...servers[runtimeKey]?.directories, [directory]: { branches, updatedAt } }, MAX_DIRECTORIES);
  const runtimes = newest({ ...servers, [runtimeKey]: { updatedAt, directories } }, MAX_SERVERS);
  try {
    getDeferredSafeStorage().setItem(STORAGE_KEY, JSON.stringify({ version: 2, runtimes }));
  } catch {
    // Storage is full: branches still load from the server.
  }
};

export const seedDirectoriesFromBranchCache = (runtimeKey: string): Map<string, DirectoryGitState> => {
  const directories = new Map<string, DirectoryGitState>();
  for (const [directory, { branches }] of Object.entries(readServers()[runtimeKey]?.directories ?? {})) {
    if (!Array.isArray(branches?.all)) continue;
    // Only a repository has branches. `lastBranchesFetch` stays 0, so they are read again.
    directories.set(directory, { ...createEmptyDirectoryState(), isGitRepo: true, branches });
  }
  return directories;
};
