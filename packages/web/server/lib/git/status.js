import path from 'path';
import {
  fsp,
  isNotGitRepositoryError,
  parseGitErrorText,
  rawOrEmpty,
  requireGitDirectory,
  trimmed,
} from './command.js';
import { createRepositoryGitContext, isGitRepository, parseNumstat, readMerge, readRebase, renamedPath } from './repository.js';

const remoteExistenceCache = new Map();

const REMOTE_EXISTENCE_CACHE_TTL_MS = 30_000;

const NOT_A_REPOSITORY = 'fatal: not a git repository (or any of the parent directories): .git';

const parseCounts = (value) => {
  const counts = value.split(/\s+/).map((part) => parseInt(part, 10));
  return counts.every(Number.isFinite) ? counts : null;
};

const hasRemote = async (git, repoRoot, remote) => {
  const key = `${repoRoot}\0${remote}`;
  const cached = remoteExistenceCache.get(key);
  if (cached && Date.now() - cached.checkedAt < REMOTE_EXISTENCE_CACHE_TTL_MS) return cached.exists;

  const exists = Boolean(await rawOrEmpty(git, ['remote', 'get-url', remote]));
  remoteExistenceCache.set(key, { exists, checkedAt: Date.now() });
  return exists;
};

const getRemoteBranchComparison = async (git, remote, branch) => {
  const remoteRef = `refs/remotes/${remote}/${branch}`;
  if (!await rawOrEmpty(git, ['rev-parse', '--verify', remoteRef])) return null;
  const counts = parseCounts(await rawOrEmpty(git, ['rev-list', '--left-right', '--count', `HEAD...${remoteRef}`]));
  return counts && { remote, branch, ahead: counts[0], behind: counts[1] };
};

// A directory that no longer exists (e.g. a worktree deleted while something
// was still polling its status) is an expected, benign condition — not a fault
// to scream about. simple-git throws "Cannot use simple-git on a directory that
// does not exist"; the underlying fs errors are ENOENT/ENOTDIR.
const isMissingDirectoryError = (error) => (
  error?.code === 'ENOENT'
  || error?.code === 'ENOTDIR'
  || /does not exist|no such file or directory/i.test(parseGitErrorText(error))
);

const MAX_NEW_FILE_STATS = 200;

const MAX_NEW_FILE_STAT_SIZE = 1024 * 1024;

/** The lines of a file Git has no numbers for; `null` when it is binary, `undefined` when it is not counted. */
const countNewFileLines = async (absolutePath) => {
  const stat = await fsp.stat(absolutePath);
  if (!stat.isFile() || stat.size > MAX_NEW_FILE_STAT_SIZE) return undefined;
  const buffer = await fsp.readFile(absolutePath);
  if (buffer.includes(0)) return null;
  const text = buffer.toString('utf8');
  return text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0;
};

/** Git quotes and escapes non-ASCII names otherwise, unlike the status the counts belong to. */
const PLAIN_NAMES = ['-c', 'core.quotepath=false'];

const readDiffStats = async ({ git, repoRoot }, files) => {
  const stats = new Map();
  const [staged, working] = await Promise.all([
    git.raw([...PLAIN_NAMES, 'diff', '--cached', '--numstat']).catch(() => ''),
    git.raw([...PLAIN_NAMES, 'diff', '--numstat']).catch(() => ''),
  ]);
  for (const entry of [...parseNumstat(staged), ...parseNumstat(working)]) {
    const filePath = renamedPath(entry.path);
    const total = stats.get(filePath) ?? { insertions: 0, deletions: 0 };
    stats.set(filePath, {
      insertions: total.insertions + entry.insertions,
      deletions: total.deletions + entry.deletions,
    });
  }

  let counted = 0;
  for (const file of files) {
    if (counted >= MAX_NEW_FILE_STATS) break;
    const statusCode = trimmed(file.working_dir) || trimmed(file.index);
    const known = stats.get(file.path);
    if (!['?', 'A'].includes(statusCode) || known?.insertions > 0) continue;
    try {
      const lines = await countNewFileLines(path.join(repoRoot, file.path));
      if (lines === undefined) continue;
      stats.set(file.path, lines === null ? known ?? { insertions: 0, deletions: 0 } : { insertions: lines, deletions: 0 });
      counted += 1;
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        console.warn('Failed to estimate diff stats for new file', file.path, error);
      }
    }
  }
  return Object.fromEntries(stats);
};

/** What an unpublished branch most likely started from. */
const selectBaseRefForUnpublished = async (git) => {
  const originHead = await rawOrEmpty(git, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']);
  const candidates = [originHead.replace(/^refs\/remotes\//, ''), 'origin/main', 'origin/master', 'main', 'master'];
  for (const ref of candidates.filter(Boolean)) {
    if (await rawOrEmpty(git, ['rev-parse', '--verify', ref])) return ref;
  }
  return null;
};

export async function getStatus(directory, options = {}) {
  // Light mode answers a poll: it leaves out everything that needs more than `git status`.
  const lightMode = options.mode === 'light';

  try {
    // Prefer an explicit non-repo check before simple-git status so a missing
    // repository never depends on process.cwd() or an opaque GitError shape.
    if (!(await isGitRepository(requireGitDirectory(directory)))) throw new Error(NOT_A_REPOSITORY);

    const context = await createRepositoryGitContext(directory);
    const { repoRoot, git } = context;

    // Use -uall to show all untracked files individually, not just directories
    const status = await git.status(['-uall']);
    const tracking = status.tracking || null;
    let { ahead, behind } = status;
    let upstreamComparison;

    if (!lightMode && status.current) {
      // Without an upstream (common for new worktree branches) Git reports no ahead/behind;
      // the number of unpublished commits is still worth showing.
      const baseRef = tracking ? null : await selectBaseRefForUnpublished(git);
      const unpublished = baseRef && parseCounts(await rawOrEmpty(git, ['rev-list', '--count', `${baseRef}..HEAD`]));
      if (unpublished) {
        ahead = unpublished[0];
        behind = 0;
      }
      if (!tracking?.startsWith('upstream/') && await hasRemote(git, repoRoot, 'upstream')) {
        upstreamComparison = await getRemoteBranchComparison(git, 'upstream', status.current);
      }
    }

    const merge = await readMerge(context);
    return {
      current: status.current,
      tracking,
      ahead,
      behind,
      upstreamComparison,
      files: status.files.map(({ path: filePath, index, working_dir }) => ({ path: filePath, index, working_dir })),
      isClean: status.isClean(),
      diffStats: lightMode ? undefined : await readDiffStats(context, status.files),
      mergeInProgress: merge && { head: merge.head.slice(0, 7), message: merge.message.split('\n')[0] },
      rebaseInProgress: await readRebase(context),
    };
  } catch (error) {
    if (isNotGitRepositoryError(error) || isMissingDirectoryError(error)) {
      // Re-throw a plain Error so route/session callers can match reliably and
      // continue enumerating other projects instead of treating GitError as 500.
      throw new Error(NOT_A_REPOSITORY);
    }
    throw error;
  }
}
