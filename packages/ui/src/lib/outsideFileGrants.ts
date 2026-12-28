import { requestExistingFileAccess } from '@/lib/desktop';
import { isFilePathWithinDirectory, normalizeFilePath } from '@/lib/path-utils';
import { runtimeFetch } from '@/lib/runtime-fetch';

const GRANT_TTL_MS = 10 * 60 * 1000;
const grantsByPath = new Map<string, { outsideFileGrant: string; expiresAt: number }>();

export const getOutsideFileGrant = (path: string): string | undefined => {
  const entry = grantsByPath.get(normalizeFilePath(path));
  return entry && entry.expiresAt > Date.now() ? entry.outsideFileGrant : undefined;
};

/**
 * Whether the server opens a file for a project: one in it, or in an extra folder of its sandbox. Never cached: a
 * file Pi has just written must count, and a refused or failed request must not read as "missing". A file it opens
 * needs no grant, and with one it could not be edited, so a grant from before is dropped.
 */
export const readFileState = async (path: string, directory: string): Promise<'exists' | 'missing' | 'unavailable'> => {
  try {
    const params = new URLSearchParams({ path, optional: 'true', directory });
    const response = await runtimeFetch(`/api/fs/stat?${params}`, { cache: 'no-store' });
    if (!response.ok) return 'unavailable';
    if ((await response.json() as { exists?: unknown }).exists === false) return 'missing';
    grantsByPath.delete(normalizeFilePath(path));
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
  const entry = { outsideFileGrant, expiresAt: Date.now() + GRANT_TTL_MS };
  grantsByPath.set(normalizeFilePath(grantedPath), entry);
  grantsByPath.set(requestedPath, entry);
  return outsideFileGrant;
};
