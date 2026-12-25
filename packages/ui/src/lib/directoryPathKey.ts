/** Normalize directory identities used by directory-scoped UI state. */
export const normalizeDirectoryPathKey = (value: string): string => {
  if (!value) return '';

  const raw = value.replace(/\\/g, '/');
  const hadUncPrefix = raw.startsWith('//');
  let normalized = raw.replace(/\/+$/g, '').replace(/\/+/g, '/');

  if (hadUncPrefix && !normalized.startsWith('//')) {
    normalized = `/${normalized}`;
  }

  if (!normalized) {
    return raw.startsWith('/') ? '/' : '';
  }

  return normalized;
};

/** Puts the server's home in place of a leading `~`; without a known home the path stays as typed. */
export const expandTilde = (path: string, home?: string | null): string => {
  const trimmed = path.trim();
  return home && /^~(?:$|[\\/])/.test(trimmed) ? `${home}${trimmed.slice(1)}` : trimmed;
};
