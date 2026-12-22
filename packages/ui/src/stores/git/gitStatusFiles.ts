import type { GitStatus } from '@/lib/api/types';

type StatusFile = GitStatus['files'][number];

/** Paths whose diff may read differently now: added, gone, staged, or edited further. */
export const changedPaths = (before: GitStatus | null, after: GitStatus): string[] => {
  const describe = (status: GitStatus | null) => {
    const files = new Map((status?.files ?? []).map((file) => [file.path, `${file.index}:${file.working_dir}`]));
    for (const [path, { insertions, deletions }] of Object.entries(status?.diffStats ?? {})) {
      files.set(path, `${files.get(path)}:${insertions}:${deletions}`);
    }
    return files;
  };
  const [old, now] = [describe(before), describe(after)];
  return [...new Set([...old.keys(), ...now.keys()])].filter((path) => old.get(path) !== now.get(path));
};

/** What the status will say about a file once it is staged or unstaged; null once it is clean. */
const moveFile = (file: StatusFile, direction: 'stage' | 'unstage'): StatusFile | null => {
  const index = (file.index || '').trim();
  const working = (file.working_dir || '').trim();
  // Git settles a conflict its own way, so wait for its answer.
  if (index === 'U' || working === 'U') return file;
  const untracked = index === '?' || working === '?';
  const code = direction === 'stage'
    ? (untracked ? 'A' : index || working)
    : working || (index === 'A' || index === '?' ? '?' : index);
  if (!code) return null;
  return direction === 'stage' ? { ...file, index: code, working_dir: ' ' } : { ...file, index: ' ', working_dir: code };
};

/** The status right after staging or unstaging, before Git says so; the same object if nothing moves. */
export const moveFiles = (status: GitStatus, paths: string[], direction: 'stage' | 'unstage'): GitStatus => {
  const moving = new Set(paths.map((path) => path.trim()));
  let moved = false;
  const files = status.files.flatMap((file) => {
    const next = moving.has(file.path) ? moveFile(file, direction) : file;
    moved ||= next !== file;
    return next ?? [];
  });
  return moved ? { ...status, files, isClean: files.length === 0 } : status;
};
