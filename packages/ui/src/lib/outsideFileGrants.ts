import { requestExistingFileAccess } from '@/lib/desktop';
import { isFilePathWithinDirectory, normalizeFilePath } from '@/lib/path-utils';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { useFilesViewTabsStore } from '@/stores/useFilesViewTabsStore';

const GRANT_TTL_MS = 10 * 60 * 1000;
type OutsideFileGrantEntry = { outsideFileGrant: string; expiresAt: number };
const desktopGrantsByPath = new Map<string, OutsideFileGrantEntry>();
const sessionGrantsByPath = new Map<string, OutsideFileGrantEntry>();
let sessionGeneration = 0;

const getGrant = (grants: Map<string, OutsideFileGrantEntry>, path: string): string | undefined => {
  const entry = grants.get(path);
  return entry && entry.expiresAt > Date.now() ? entry.outsideFileGrant : undefined;
};

export const getOutsideFileGrant = (path: string): string | undefined => {
  const requestedPath = normalizeFilePath(path);
  return getGrant(sessionGrantsByPath, requestedPath) ?? getGrant(desktopGrantsByPath, requestedPath);
};

export const clearSessionOutsideFileGrants = (): void => {
  sessionGeneration += 1;
  sessionGrantsByPath.clear();
};

/**
 * Whether the server opens a file for a project: one in it, or in an extra folder of its sandbox. Never cached: a
 * file Pi has just written must count, and a refused or failed request must not read as "missing". Session mode
 * mints a read-write grant for an outside file. Without session mode, a per-file grant is read-only and is dropped.
 */
export const readFileState = async (path: string, directory: string): Promise<'exists' | 'missing' | 'unavailable'> => {
  const requestedPath = normalizeFilePath(path);
  if (!requestedPath || !directory) return 'unavailable';
  const outsideSession = useFilesViewTabsStore.getState().outsideWorkspaceByRoot[normalizeFilePath(directory)] === true;
  try {
    const outsideFileGrant = outsideSession && !isFilePathWithinDirectory(requestedPath, directory)
      ? await ensureOutsideFileGrant(requestedPath)
      : undefined;
    const params = new URLSearchParams({ path: requestedPath, optional: 'true', directory });
    if (outsideFileGrant) {
      params.set('allowOutsideWorkspace', 'true');
      params.set('outsideFileGrant', outsideFileGrant);
    }
    const response = await runtimeFetch(`/api/fs/stat?${params}`, { cache: 'no-store' });
    if (!response.ok) return 'unavailable';
    if ((await response.json() as { exists?: unknown }).exists === false) return 'missing';
    if (!outsideFileGrant) {
      desktopGrantsByPath.delete(requestedPath);
      if (!outsideSession) sessionGrantsByPath.delete(requestedPath);
    }
    return 'exists';
  } catch {
    return 'unavailable';
  }
};

export const ensureOutsideFileGrantForDesktop = async (
  path: string,
  workspaceRoot: string,
): Promise<string | undefined> => {
  const requestedPath = normalizeFilePath(path);
  if (!requestedPath || !workspaceRoot || isFilePathWithinDirectory(requestedPath, workspaceRoot)) {
    return undefined;
  }

  const existing = getGrant(desktopGrantsByPath, requestedPath);
  if (existing) return existing;

  const { success, path: grantedPath, outsideFileGrant } = await requestExistingFileAccess(requestedPath);
  if (!success || !grantedPath || !outsideFileGrant) return undefined;

  // The app may answer with the file's real path, so both spellings find the grant.
  const entry = { outsideFileGrant, expiresAt: Date.now() + GRANT_TTL_MS };
  desktopGrantsByPath.set(normalizeFilePath(grantedPath), entry);
  desktopGrantsByPath.set(requestedPath, entry);
  return outsideFileGrant;
};

/** Mints a read-write grant for one outside file through the server. */
export const ensureOutsideFileGrant = async (path: string): Promise<string | undefined> => {
  const requestedPath = normalizeFilePath(path);
  if (!requestedPath) return undefined;

  const existing = getGrant(sessionGrantsByPath, requestedPath);
  if (existing) return existing;

  const generation = sessionGeneration;
  const response = await runtimeFetch('/api/fs/grant', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: requestedPath }),
  });
  if (!response.ok || generation !== sessionGeneration) return undefined;

  const answer = await response.json().catch(() => null) as { path?: unknown; outsideFileGrant?: unknown } | null;
  if (generation !== sessionGeneration || typeof answer?.outsideFileGrant !== 'string' || !answer.outsideFileGrant) return undefined;

  const grantedPath = typeof answer.path === 'string' ? answer.path : requestedPath;
  const entry = { outsideFileGrant: answer.outsideFileGrant, expiresAt: Date.now() + GRANT_TTL_MS };
  sessionGrantsByPath.set(normalizeFilePath(grantedPath), entry);
  sessionGrantsByPath.set(requestedPath, entry);
  return entry.outsideFileGrant;
};
