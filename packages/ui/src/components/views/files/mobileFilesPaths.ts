import { getParentDirectoryPath, isAbsolutePath, isPathWithinRoot, normalizePath } from './filesViewModel';

export const getNameFromPath = (path: string): string =>
  normalizePath(path).split('/').filter(Boolean).at(-1) ?? '/';

/** The folder above this one, or null at the project's own folder. */
export const getParentWithin = (directory: string, root: string): string | null => {
  const parent = getParentDirectoryPath(directory);
  return parent !== normalizePath(directory) && isPathWithinRoot(parent, root) ? parent : null;
};

export const resolveChildPath = (child: string, currentDirectory: string): string => {
  const path = normalizePath(child);
  return isAbsolutePath(path) ? path : `${currentDirectory.replace(/\/$/, '')}/${path}`;
};
