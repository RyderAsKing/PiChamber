import { requestExistingFileAccess } from '@/lib/desktop';
import { isFilePathWithinDirectory, normalizeFilePath } from '@/lib/path-utils';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { useFilesViewTabsStore } from '@/stores/useFilesViewTabsStore';

const GRANT_TTL_MS = 10 * 60 * 1000;
type OutsideFileGrantEntry = { outsideFileGrant: string; expiresAt: number; session: boolean };
const grantsByPath = new Map<string, OutsideFileGrantEntry>();

export const getOutsideFileGrant = (path: string): string | undefined => {
  const entry = grantsByPath.get(normalizeFilePath(path));
  return entry && entry.expiresAt > Date.now() ? entry.outsideFileGrant : undefined;
};

export const clearSessionOutsideFileGrants = (): void => {
  for (const [path, entry] of grantsByPath) {
    if (entry.session) grantsByPath.delete(path);
  }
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
    if (!outsideFileGrant) grantsByPath.delete(requestedPath);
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

  const existing = getOutsideFileGrant(requestedPath);
  if (existing) return existing;

  const { success, path: grantedPath, outsideFileGrant } = await requestExistingFileAccess(requestedPath);
  if (!success || !grantedPath || !outsideFileGrant) return undefined;

  // The app may answer with the file's real path, so both spellings find the grant.
  const entry = { outsideFileGrant, expiresAt: Date.now() + GRANT_TTL_MS, session: false };
  grantsByPath.set(normalizeFilePath(grantedPath), entry);
  grantsByPath.set(requestedPath, entry);
  return outsideFileGrant;
};

/** Mints a read-write grant for one outside file through the server. */
export const ensureOutsideFileGrant = async (path: string): Promise<string | undefined> => {
  const requestedPath = normalizeFilePath(path);
  if (!requestedPath) return undefined;

  const existing = grantsByPath.get(requestedPath);
  if (existing?.session && existing.expiresAt > Date.now()) return existing.outsideFileGrant;

  const response = await runtimeFetch('/api/fs/grant', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: requestedPath }),
  });
  if (!response.ok) return undefined;

  const answer = await response.json().catch(() => null) as { path?: unknown; outsideFileGrant?: unknown } | null;
  if (typeof answer?.outsideFileGrant !== 'string' || !answer.outsideFileGrant) return undefined;

  const grantedPath = typeof answer.path === 'string' ? answer.path : requestedPath;
  const entry = { outsideFileGrant: answer.outsideFileGrant, expiresAt: Date.now() + GRANT_TTL_MS, session: true };
  grantsByPath.set(normalizeFilePath(grantedPath), entry);
  grantsByPath.set(requestedPath, entry);
  return entry.outsideFileGrant;
};
