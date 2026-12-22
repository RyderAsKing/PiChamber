import { requestExistingFileAccess } from '@/lib/desktop';
import { isFilePathWithinDirectory, normalizeFilePath } from '@/lib/path-utils';

const GRANT_TTL_MS = 10 * 60 * 1000;
const grantsByPath = new Map<string, { outsideFileGrant: string; expiresAt: number }>();

export const getOutsideFileGrant = (path: string): string | undefined => {
  const entry = grantsByPath.get(normalizeFilePath(path));
  return entry && entry.expiresAt > Date.now() ? entry.outsideFileGrant : undefined;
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
