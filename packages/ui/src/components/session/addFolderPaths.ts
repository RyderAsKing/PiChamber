/**
 * The Add folder dialog writes paths with `/` between folders on every server,
 * and keeps the `/` that `/`, `C:/` and a network share end in.
 */
export const withSlashes = (path: string): string => path.replace(/\\/g, '/');

const isWindowsHome = (home: string): boolean => /^([a-z]:|\/\/)/i.test(withSlashes(home));

/**
 * Repeated slashes become one. Two in front name a network share, but only on
 * a Windows server: elsewhere `//srv` is `/srv`, and keeping both spellings
 * would add one folder as two projects.
 */
const withSingleSlashes = (path: string, home: string): string => {
  const single = withSlashes(path).replace(/\/{2,}/g, '/');
  return /^[\\/]{2}/.test(path) && isWindowsHome(home) ? `/${single}` : single;
};

/** What the path field holds: a whole path written after the one already there takes its place. */
export const asOnePath = (typed: string, before: string, home: string): string => {
  const added = before && typed.startsWith(before) ? typed.slice(before.length) : '';
  const written = /^[\\/]+[^\\/]/.test(added) && before.endsWith('/') ? added : typed;
  return withSingleSlashes(written.replace(/^.*\/(?=~\/|[a-z]:[\\/])/i, ''), home);
};

export const withoutEnd = (path: string): string => path.replace(/(?!^)\/+$/, '').replace(/^[a-z]:$/i, '$&/');
export const asFolder = (path: string): string => (!path.trim() || path.trim().endsWith('/') ? path.trim() : `${path.trim()}/`);

/** The folder part of what is typed, up to its last slash. */
export const folderOf = (path: string): string => path.slice(0, path.lastIndexOf('/') + 1) || path;
export const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** The folder above, or null at the root of a disk or share, and while a name is still being typed. */
export const parentOf = (path: string): string | null =>
  (path.endsWith('/') && !/^(~?\/|[a-z]:\/|\/\/[^/]+(\/[^/]+)?\/)$/i.test(path) ? folderOf(path.slice(0, -1)) : null);

/** Writes a leading `~` out as the server's home folder. Until that is known, the path stays as it is. */
export const expandHome = (path: string, home: string): string => {
  const written = withSlashes(path);
  return home && /^~(\/|$)/.test(written) ? `${withSlashes(home).replace(/\/+$/, '')}${written.slice(1)}` || '/' : written;
};

/** Where the path field starts: the default projects folder, else the server's home folder. */
export const startFolder = (defaultFolder: string | null, home: string): string =>
  asFolder(expandHome(withSingleSlashes(defaultFolder?.trim() || '~/', home), home));

/** Whether a path says where it is by itself: `/srv`, `~/code`, `C:\source`, `\\server\share`. */
export const isWholePath = (path: string): boolean => /^(\/|~(\/|$)|[a-z]:(\/|$))/i.test(withSlashes(path.trim()));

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
