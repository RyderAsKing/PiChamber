import type { GitStatus } from '@/lib/api/types';

export type GitStatusFile = GitStatus['files'][number];

/** A file a merge or rebase left for you to resolve. */
export function isConflictedStatusFile(file: GitStatusFile): boolean {
  return ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(`${file.index}${file.working_dir}`);
}

export function isStagedStatusFile(file: GitStatusFile): boolean {
  const index = file.index?.trim();
  return Boolean(index && index !== '?') && !isConflictedStatusFile(file);
}

export function isWorkingStatusFile(file: GitStatusFile): boolean {
  return Boolean(file.working_dir?.trim()) || file.index?.trim() === '?';
}

export function isStagedOnlyStatusFile(file: GitStatusFile): boolean {
  return isStagedStatusFile(file) && !isWorkingStatusFile(file);
}

export function isNewStatusFile(file: GitStatusFile): boolean {
  const index = file.index?.trim();
  const working = file.working_dir?.trim();
  return index === 'A' || working === 'A' || index === '?' || working === '?';
}
