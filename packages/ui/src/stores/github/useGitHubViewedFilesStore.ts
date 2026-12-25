import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { createDeferredSafeJSONStorage } from '@/stores/utils/safeStorage';

/** How many pull requests keep their marks; the ones marked longest ago go first. */
export const MAX_VIEWED_FILE_HEADS = 50;

type ViewedFiles = { viewed: string[]; headSha: string | null };

const NONE: readonly string[] = [];

const viewedAt = (entry: ViewedFiles | undefined, headSha: string | null): readonly string[] =>
  entry?.headSha === headSha ? entry.viewed : NONE;

const keyOf = (repo: string, number: number): string => `${repo}#${number}`;

/** Files marked as viewed, by `repo#number`. A mark holds for the commit it was made at. */
export const useGitHubViewedFilesStore = create<{ entries: Record<string, ViewedFiles> }>()(
  persist(() => ({ entries: {} }), {
    name: 'pichamber:github-viewed-files',
    version: 1,
    storage: createDeferredSafeJSONStorage(),
  }),
);

export const useViewedFiles = (repo: string, number: number, headSha: string | null): readonly string[] =>
  useGitHubViewedFilesStore(({ entries }) => viewedAt(entries[keyOf(repo, number)], headSha));

export const setFileViewed = (repo: string, number: number, headSha: string | null, path: string, isViewed: boolean): void => {
  useGitHubViewedFilesStore.setState(({ entries: { [keyOf(repo, number)]: entry, ...others } }) => {
    const rest = viewedAt(entry, headSha).filter((viewed) => viewed !== path);
    const next = [...Object.entries(others), [keyOf(repo, number), { headSha, viewed: isViewed ? [...rest, path] : rest }] as const];
    return { entries: Object.fromEntries(next.slice(-MAX_VIEWED_FILE_HEADS)) };
  });
};
