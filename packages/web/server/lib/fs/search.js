const FILE_SEARCH_MAX_CONCURRENCY = 5;
const FILE_SEARCH_EXCLUDED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.cache',
  'coverage',
  'tmp',
  'logs',
]);

const WORD_SEPARATORS = new Set(['/', '_', '-', '.', ' ']);

/** How well `candidate` matches the lower-case `query`, or null when it does not. */
const fuzzyMatchScore = (q, candidate) => {
  if (!q) return 0;

  const c = candidate.toLowerCase();
  const direct = c.indexOf(q);
  if (direct !== -1) {
    const bonus = direct === 0 ? 20 : WORD_SEPARATORS.has(c[direct - 1]) ? 15 : 0;
    return 100 + bonus - Math.min(direct, 20) - Math.floor(c.length / 5);
  }

  let score = 0;
  let lastIndex = -1;
  let consecutive = 0;

  for (const ch of q.split('')) {
    if (ch === ' ') continue;

    const idx = c.indexOf(ch, lastIndex + 1);
    if (idx === -1) return null;

    const gap = idx - lastIndex - 1;
    consecutive = gap === 0 ? consecutive + 1 : 0;

    score += 10;
    score += Math.max(0, 18 - idx);
    score -= Math.min(gap, 10);
    if (idx === 0) score += 12;
    else if (WORD_SEPARATORS.has(c[idx - 1])) score += 10;
    score += consecutive > 0 ? 12 : 0;
    lastIndex = idx;
  }

  score += Math.max(0, 24 - Math.floor(c.length / 3));
  return score;
};

export const createFsSearchRuntime = ({
  fsPromises,
  path,
  spawn,
  resolveGitBinaryForSpawn,
  gitCheckIgnoreTimeoutMs,
}) => {
  const timeoutMs = gitCheckIgnoreTimeoutMs > 0 && Number.isFinite(gitCheckIgnoreTimeoutMs) ? gitCheckIgnoreTimeoutMs : 2500;
  const inFlightChecks = new Map();

  const checkIgnore = (directory, names) => new Promise((resolve, reject) => {
    const child = spawn(resolveGitBinaryForSpawn(), ['check-ignore', '-z', '--stdin'], {
      cwd: directory,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Timed out while checking gitignore rules'));
    }, timeoutMs);
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (data) => { stdout += data; });
    child.on('close', () => {
      clearTimeout(timeout);
      resolve(new Set(stdout.split('\0').filter(Boolean)));
    });
    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    // Git may leave before reading every name, which "close" already reports.
    child.stdin.on('error', () => {});
    child.stdin.end(names.join('\0'));
  });

  /** The names in `directory` that Git ignores. Rejects when Git cannot say; equal checks at the same time share one. */
  const gitIgnoredNames = async (directory, names) => {
    if (names.length === 0) return new Set();
    const key = [directory, ...names].join('\0');
    if (!inFlightChecks.has(key)) {
      inFlightChecks.set(key, checkIgnore(directory, names).finally(() => inFlightChecks.delete(key)));
    }
    return inFlightChecks.get(key);
  };

  /** What a search may show from one folder. An unreadable folder counts as empty. */
  const listVisible = async (directory, { includeHidden, respectGitignore }) => {
    const dirents = await fsPromises.readdir(directory, { withFileTypes: true }).catch(() => []);
    let ignored = new Set();
    if (respectGitignore) {
      try {
        ignored = await gitIgnoredNames(directory, dirents.map((dirent) => dirent.name));
      } catch (cause) {
        throw new Error(`Failed to apply gitignore rules in ${directory}`, { cause });
      }
    }
    return dirents
      .filter(({ name }) => (includeHidden || !name.startsWith('.')) && !ignored.has(name))
      .filter((dirent) => !dirent.isDirectory() || !FILE_SEARCH_EXCLUDED_DIRS.has(dirent.name.toLowerCase()))
      .map((dirent) => ({ dirent, fullPath: path.join(directory, dirent.name) }));
  };

  const searchFilesystemFiles = async (rootPath, { limit, query, type, ...visibility }) => {
    const normalizedQuery = query.trim().toLowerCase();
    const matchAll = normalizedQuery.length === 0;
    const collectLimit = matchAll ? limit : Math.max(limit * 3, 200);
    const queue = [rootPath];
    const candidates = [];

    const consider = (name, fullPath, extension) => {
      const relativePath = path.relative(rootPath, fullPath).split(path.sep).join('/');
      const score = fuzzyMatchScore(normalizedQuery, relativePath);
      if (score !== null) candidates.push({ name, path: fullPath, relativePath, extension, score });
    };

    while (queue.length > 0 && candidates.length < collectLimit) {
      const batch = queue.splice(0, FILE_SEARCH_MAX_CONCURRENCY);
      const folders = await Promise.all(batch.map((directory) => listVisible(directory, visibility)));
      for (const { dirent, fullPath } of folders.flat()) {
        if (dirent.isDirectory()) {
          queue.push(fullPath);
          if (type === 'directory') consider(dirent.name, fullPath);
        } else if (dirent.isFile() && type !== 'directory') {
          consider(dirent.name, fullPath, dirent.name.includes('.') ? dirent.name.split('.').pop().toLowerCase() : undefined);
          if (candidates.length >= collectLimit) break;
        }
      }
    }

    if (!matchAll) {
      candidates.sort((a, b) => b.score - a.score
        || a.relativePath.length - b.relativePath.length
        || a.relativePath.localeCompare(b.relativePath));
    }
    return candidates.slice(0, limit);
  };

  return { searchFilesystemFiles, gitIgnoredNames };
};
