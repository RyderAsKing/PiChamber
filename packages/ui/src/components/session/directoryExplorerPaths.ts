const isRootPath = (value: string): boolean => value === '/';

const isWindowsPath = (value: string): boolean => /^[a-zA-Z]:(?:\/|$)/.test(value) || value.startsWith('//');

/** `//server` or `//server/share`: nothing above either can be listed. */
const isNetworkRootPath = (value: string): boolean => /^\/\/[^/]+(?:\/[^/]+)?$/.test(value);

export const normalizeSeparators = (value: string): string => value.replace(/\\/g, '/');

/**
 * Repeated separators become one. A leading `//` names a network share only on
 * a Windows server; elsewhere `//srv` is `/srv`, and keeping both spellings
 * would add the same folder as two projects.
 */
export const collapsePathSeparators = (value: string, homeDirectory: string): string => {
  const normalized = normalizeSeparators(value);
  if (normalized.startsWith('//') && isWindowsPath(normalizeSeparators(homeDirectory))) {
    return `//${normalized.replace(/^\/+/, '').replace(/\/{2,}/g, '/')}`;
  }
  return normalized.replace(/\/{2,}/g, '/');
};

export const trimTrailingSeparators = (value: string): string => {
  if (!value || isRootPath(value)) return value;
  let result = value;
  while (result.length > 1 && result.endsWith('/')) {
    result = result.slice(0, -1);
  }
  return result;
};

export const hasTrailingPathSeparator = (value: string): boolean => value.endsWith('/');

export const ensureBrowseDirectoryPath = (value: string): string => {
  const trimmed = value.trim();
  if (!trimmed || hasTrailingPathSeparator(trimmed)) return trimmed;
  return `${trimmed}/`;
};

const getLastPathSeparatorIndex = (value: string): number => value.lastIndexOf('/');

export const getBrowseDirectoryPath = (value: string): string => {
  if (hasTrailingPathSeparator(value)) return value;
  const lastSeparator = getLastPathSeparatorIndex(value);
  if (lastSeparator < 0) return value;
  return value.slice(0, lastSeparator + 1);
};

export const getBrowseLeafPathSegment = (value: string): string => {
  const lastSeparator = getLastPathSeparatorIndex(value);
  return value.slice(lastSeparator + 1);
};

export const getBrowseParentPath = (value: string): string | null => {
  const trimmed = trimTrailingSeparators(value.trim());
  if (
    !trimmed
    || trimmed === '~'
    || trimmed === '~/'
    || trimmed === '/'
    || /^[a-zA-Z]:\/?$/.test(trimmed)
    || isNetworkRootPath(trimmed)
  ) return null;
  const lastSeparator = getLastPathSeparatorIndex(trimmed);
  if (lastSeparator < 0) return null;
  if (trimmed.startsWith('~/') && lastSeparator <= 1) return '~/';
  if (lastSeparator === 0) return '/';
  return `${trimmed.slice(0, lastSeparator)}/`;
};

export const canNavigateUp = (value: string): boolean => (
  hasTrailingPathSeparator(value) && getBrowseParentPath(value) !== null
);

export const getBrowseCurrentFolderName = (value: string): string | null => {
  if (!canNavigateUp(value)) return null;
  const trimmed = trimTrailingSeparators(value.trim());
  const name = getBrowseLeafPathSegment(trimmed);
  return name || trimmed;
};

export const appendBrowsePathSegment = (currentPath: string, segment: string): string => (
  `${getBrowseDirectoryPath(currentPath)}${segment}/`
);

export const normalizeDirectoryPath = (path: string | null | undefined): string | null => {
  if (!path) return null;
  const normalized = trimTrailingSeparators(normalizeSeparators(path.trim()));
  if (!normalized) return null;
  return normalized.toLowerCase();
};

/** Writes a leading `~` out as the server's home folder. Other paths, or an unknown home, are left alone. */
export const expandHomePath = (value: string, homeDirectory: string): string => {
  const normalized = normalizeSeparators(value);
  if (!homeDirectory || (normalized !== '~' && !normalized.startsWith('~/'))) return value;
  const home = trimTrailingSeparators(normalizeSeparators(homeDirectory));
  if (normalized === '~') return home;
  return isRootPath(home) ? normalized.slice(1) : `${home}${normalized.slice(1)}`;
};

/** Where the dialog's path field starts: the default folder, else the server's home folder. */
export const resolveInitialBrowseQuery = (
  defaultProjectsDir: string | null | undefined,
  homeDirectory: string,
): string => {
  const start = defaultProjectsDir?.trim() || '~/';
  return ensureBrowseDirectoryPath(expandHomePath(collapsePathSeparators(start, homeDirectory), homeDirectory));
};

/** Whether a path says where it is by itself: `/srv`, `~/code`, `C:\source`, `\\server\share`. */
export const isFullPath = (value: string): boolean => /^(?:\/|~(?:\/|$)|[a-zA-Z]:(?:\/|$))/.test(normalizeSeparators(value.trim()));

export const preserveRootSeparator = (value: string): string => {
  const trimmed = trimTrailingSeparators(value);
  return /^[a-zA-Z]:$/.test(trimmed) ? `${trimmed}/` : trimmed;
};

export const getAbsoluteParentPath = (value: string): string | null => {
  const normalized = preserveRootSeparator(normalizeSeparators(value.trim()));
  if (
    !normalized
    || normalized === '/'
    || /^[a-zA-Z]:\/$/.test(normalized)
    || isNetworkRootPath(normalized)
  ) return null;
  const lastSeparator = getLastPathSeparatorIndex(normalized);
  if (lastSeparator < 0) return null;
  if (lastSeparator === 0) return '/';
  return preserveRootSeparator(normalized.slice(0, lastSeparator));
};
