import type { IconName } from '@/components/icon/icons';
import type { GitHubPullRequestFile } from '@/lib/api/types';

/** A file with more changed lines than this waits behind a button. */
const LARGE_FILE_CHANGED_LINES = 800;
/** How many of the first files start open. */
const OPEN_AT_FIRST = 3;

const FILE_STATUS: Record<string, { icon: IconName; letter: string; tint: string }> = {
  added: { icon: 'add-circle', letter: 'A', tint: 'text-[var(--status-success)]' },
  removed: { icon: 'subtract', letter: 'D', tint: 'text-[var(--status-error)]' },
  modified: { icon: 'pencil', letter: 'M', tint: 'text-[var(--status-warning)]' },
  renamed: { icon: 'expand-up-down', letter: 'R', tint: 'text-[var(--status-info)]' },
};
const OTHER_STATUS = { icon: 'file' as const, letter: '', tint: 'text-muted-foreground' };

export const fileStatus = ({ status }: GitHubPullRequestFile) => FILE_STATUS[status ?? ''] ?? OTHER_STATUS;

export const splitFilePath = (filename: string): { dir: string; base: string } => {
  const slash = filename.lastIndexOf('/');
  return { dir: filename.slice(0, Math.max(slash, 0)), base: filename.slice(slash + 1) };
};

export const changedLines = ({ additions = 0, deletions = 0, changes = 0 }: GitHubPullRequestFile): number =>
  additions + deletions || changes;

export const isLargeFile = (file: GitHubPullRequestFile): boolean => changedLines(file) > LARGE_FILE_CHANGED_LINES;

export const startsCollapsed = (file: GitHubPullRequestFile, index: number): boolean => index >= OPEN_AT_FIRST || isLargeFile(file);

/** Files by the folder they are in, folders and files by name, files at the root last. */
export const groupFilesByFolder = (files: readonly GitHubPullRequestFile[]): Array<{ folder: string; files: GitHubPullRequestFile[] }> => {
  const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });
  const folders = new Map<string, GitHubPullRequestFile[]>();
  for (const file of [...files].sort((a, b) => byName(a.filename, b.filename))) {
    const { dir } = splitFilePath(file.filename);
    folders.set(dir, [...(folders.get(dir) ?? []), file]);
  }
  return [...folders]
    .map(([folder, inFolder]) => ({ folder, files: inFolder }))
    .sort((a, b) => Number(!a.folder) - Number(!b.folder) || byName(a.folder, b.folder));
};

/** The file on GitHub, at the pull request's own commit. `repo` is `host/owner/name`. */
export const githubFileUrl = (repo: string, headSha: string, filename: string): string =>
  `https://${repo}/blob/${headSha}/${filename.split('/').map(encodeURIComponent).join('/')}`;
