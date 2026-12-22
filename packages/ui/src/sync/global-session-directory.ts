import { isDesktopLocalOriginActive } from '@/lib/desktop';
import { normalizePath } from '@/lib/pathNormalization';
import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';

/** Stands for "Don't work in a folder": sessions that start at home. */
export const GLOBAL_PROJECT_ID = '__home__';

export const getGlobalSessionDirectories = (homeDirectory?: string | null): string[] => {
  const directories = ['~'];
  const add = (candidate: string | null | undefined): void => {
    const normalized = normalizePath(candidate);
    if (normalized && !directories.includes(normalized)) directories.push(normalized);
  };

  add(homeDirectory);
  try {
    add(getDeferredSafeStorage().getItem('homeDirectory'));
  } catch { /* storage unavailable */ }
  // The desktop app injects its own machine's home, which names the server's
  // home only while the app is on its built-in server. On a remote server it
  // is another machine's path (C:/Users/... against a Linux server).
  try {
    if (typeof window !== 'undefined' && isDesktopLocalOriginActive()) add(window.__PICHAMBER_HOME__);
  } catch { /* window unavailable */ }

  return directories;
};

export const isGlobalSessionDirectory = (
  directory: string | null | undefined,
  homeDirectory?: string | null,
): boolean => {
  const normalized = normalizePath(directory);
  return Boolean(normalized && getGlobalSessionDirectories(homeDirectory).includes(normalized));
};

/**
 * The registered project rooted at the home directory, if any. Such a project
 * owns the sessions started at home, so they are no longer global. Only the
 * exact home root counts: a project above home never claims them. When more
 * than one root names home (a stale alias), the longest root wins, then the
 * lowest id: the same order `createSessionOwnershipIndex` uses.
 */
export const findHomeProject = <T extends { id: string; path: string }>(
  projects: readonly T[],
  homeDirectory?: string | null,
): T | null => {
  let best: { project: T; root: string } | null = null;
  for (const project of projects) {
    const root = normalizePath(project.path);
    if (!root || !isGlobalSessionDirectory(root, homeDirectory)) continue;
    if (
      !best
      || root.length > best.root.length
      || (root.length === best.root.length && project.id.localeCompare(best.project.id) < 0)
    ) {
      best = { project, root };
    }
  }
  return best?.project ?? null;
};
