import { normalizePath } from '@/lib/pathNormalization';
import { getGlobalSessionDirectories } from '@/sync/global-session-directory';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { buildAvailableWorktreesByProject, useWorktreeStore } from '@/stores/useWorktreeStore';

/**
 * The folders whose sessions the sidebar shows: projects, their discovered
 * worktrees, and home, whose sessions must be found after a reload even though
 * it is not a project.
 *
 * A project and a worktree on one path spelled with other letter case are one
 * folder. The spelling itself is kept, since the server looks the path up on a
 * file system that may care about case.
 */
export const listKnownSessionDirectories = (): string[] => {
  const { projects } = useProjectsStore.getState();
  const worktrees = [...buildAvailableWorktreesByProject(projects, useWorktreeStore.getState()).values()].flat();
  const home = getGlobalSessionDirectories(useDirectoryStore.getState().homeDirectory).filter((path) => path !== '~');
  const directories = new Map<string, string>();
  for (const path of [...projects.map((project) => project.path), ...worktrees.map((worktree) => worktree.path), ...home]) {
    const directory = normalizePath(path);
    const key = directory?.toLowerCase();
    if (directory && key && !directories.has(key)) directories.set(key, directory);
  }
  return [...directories.values()];
};
