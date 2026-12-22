/** The Add folder dialog shows paths the way people type them: `/` between folders, and `~` for home. */
export const withSlashes = (path: string): string => path.replace(/\\/g, '/');

/** What the path field holds. It starts at `~/`, and a whole path written after that takes its place. */
export const asOnePath = (typed: string): string =>
  withSlashes(typed).replace(/^~\/(?=~\/|\/[^/]|[A-Za-z]:\/)/, '').replace(/\/{2,}/g, '/');
export const withoutEnd = (path: string): string => path.replace(/(?!^)\/+$/, '');
export const asFolder = (path: string): string => (!path.trim() || path.trim().endsWith('/') ? path.trim() : `${path.trim()}/`);

/** The folder part of what is typed, up to its last slash. */
export const folderOf = (path: string): string => path.slice(0, path.lastIndexOf('/') + 1) || path;
export const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** The folder above, or null at home, at the root, and while a name is still being typed. */
export const parentOf = (path: string): string | null => {
  const inside = withoutEnd(path);
  return path.endsWith('/') && inside !== '/' && inside.includes('/') ? folderOf(inside) : null;
};

export const toAbsolute = (path: string, home: string): string => path.trim().replace(/^~(?=\/|$)/, () => home);
export const toShown = (path: string, home: string): string => {
  const [folder, base] = [asFolder(withSlashes(path)), asFolder(withSlashes(home))];
  return base.length > 1 && folder.toLowerCase().startsWith(base.toLowerCase()) ? `~/${folder.slice(base.length)}` : folder;
};

/** Two paths with the same key are the same folder. */
export const folderKey = (path: string): string => withoutEnd(withSlashes(path.trim())).toLowerCase();

/**
 * The folder a clone lands in, read from the URL the way the server's
 * `/api/fs/clone` reads it. Empty when the URL names no folder.
 */
export const repositoryName = (url: string): string =>
  url.trim().split(/[?#]/, 1)[0].match(/([^/:]+?)(?:\.git)?\/?$/)?.[1].trim() ?? '';

/** Why this can't name a new folder, or null when it can. */
export const nameProblem = (name: string): string | null => {
  if (!name.trim()) return 'Enter a name for the folder.';
  if (/[/\\]/.test(name)) return 'A name can’t contain / or \\.';
  return /^\.\.?$/.test(name.trim()) ? 'Choose a different name.' : null;
};
