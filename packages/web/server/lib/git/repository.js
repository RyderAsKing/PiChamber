import fs from 'fs';
import path from 'path';
import { isPathInside } from '../path-inside.js';
import {
  createGit,
  createKeyedQueue,
  fsp,
  normalizeDirectoryPath,
  parseGitErrorText,
  rawOrEmpty,
  requireGitDirectory,
  runGitCommand,
  runGitCommandOrThrow,
  succeeds,
  trimmed,
  unique,
} from './command.js';

const indexMutations = createKeyedQueue();

const resolveGitRepositoryRoot = async (directoryPath, git) => (
  path.resolve(directoryPath, trimmed(await git.raw(['rev-parse', '--show-toplevel'])))
);

export const createRepositoryGitContext = async (directory) => {
  const directoryPath = requireGitDirectory(directory);
  const directoryGit = createGit(directoryPath);
  const repoRoot = await resolveGitRepositoryRoot(directoryPath, directoryGit);
  const git = path.resolve(directoryPath) === repoRoot ? directoryGit : createGit(repoRoot);
  return { directoryPath, directoryGit, repoRoot, git };
};

export const withGitIndexMutationQueue = async (directory, task) => {
  const directoryPath = requireGitDirectory(directory);
  // Without a repository root, the directory itself still keeps its own changes in order.
  const key = await createRepositoryGitContext(directoryPath).then(({ repoRoot }) => repoRoot, () => path.resolve(directoryPath));
  return indexMutations.run(key, task);
};

export const toGitPath = (value) => value.replace(/\\/g, '/');

/** A file named from the repository root or from the opened folder, whichever Git or the disk knows. */
export const resolveGitFileContext = async ({ directoryPath, directoryGit, repoRoot }, filePath) => {
  const candidates = unique([path.resolve(repoRoot, filePath), path.resolve(directoryPath, filePath)]);

  for (const absolutePath of candidates) {
    if (!isPathInside(repoRoot, absolutePath)) continue;

    const repoPath = toGitPath(path.relative(repoRoot, absolutePath));
    const worktreeEntry = await fsp.lstat(absolutePath).catch(() => null);
    const isSymbolicLink = worktreeEntry?.isSymbolicLink() ?? false;
    if (
      worktreeEntry?.isFile()
      || isSymbolicLink
      || await succeeds(directoryGit, ['cat-file', '-e', `:${repoPath}`])
      || await succeeds(directoryGit, ['cat-file', '-e', `HEAD:${repoPath}`])
    ) {
      return { absolutePath, repoPath, isSymbolicLink };
    }
  }

  throw new Error('Invalid file path');
};

export const resolveRepoPaths = async (context, filePaths) => unique(await Promise.all(
  filePaths.map(async (filePath) => (await resolveGitFileContext(context, filePath)).repoPath)
));

export const cleanBranchName = (branch) => (branch ? branch.replace(/^(?:refs\/heads\/|heads\/|refs\/)/, '') : branch);

export const canonicalPath = async (input) => {
  const absolutePath = path.resolve(input);
  const realPath = await fsp.realpath(absolutePath).catch(() => absolutePath);
  const normalized = path.normalize(realPath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

export const refExists = async (cwd, fullRef) => (
  (await runGitCommand(cwd, ['show-ref', '--verify', '--quiet', fullRef])).success
);

export const localBranchExists = (cwd, branch) => refExists(cwd, `refs/heads/${branch}`);

export const isMissingPathspecError = (error) => {
  const text = parseGitErrorText(error);
  return text.includes('pathspec') && text.includes('did not match any files');
};

export const mentions = (error, phrases) => {
  const message = String(error?.message || error || '').toLowerCase();
  return phrases.some((phrase) => message.includes(phrase));
};

/** How many fields stand before the name, by the kind of a line that has some. */
const STATUS_FIELDS = { 1: 8, 2: 9, u: 10 };

/**
 * The branch and every changed file, new ones one by one. simple-git's own
 * status takes the spaces off both ends of a name, which can name another file.
 */
export const readStatus = async (git) => {
  const status = { current: null, tracking: null, ahead: 0, behind: 0, files: [], conflicted: [] };
  const lines = (await git.raw(['status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z'])).split('\0');
  while (lines.length > 0) {
    const line = lines.shift();
    const parts = line.split(' ');
    const [kind, field, ...values] = parts;
    if (field === 'branch.head') status.current = values[0] === '(detached)' ? 'HEAD' : values[0];
    else if (field === 'branch.upstream') status.tracking = values[0];
    else if (field === 'branch.ab') [status.ahead, status.behind] = values.map((count) => Math.abs(Number(count)) || 0);
    else if (kind === '?') status.files.push({ path: line.slice(2), index: '?', working_dir: '?' });
    else if (Object.hasOwn(STATUS_FIELDS, kind)) {
      const filePath = parts.slice(STATUS_FIELDS[kind]).join(' ');
      const [index, workingDir] = field.replaceAll('.', ' ');
      status.files.push({ path: filePath, index, working_dir: workingDir });
      if (kind === 'u') status.conflicted.push(filePath);
      // The name it had before follows.
      if (kind === '2') lines.shift();
    }
  }
  return status;
};

/** Runs a Git step that may stop on conflicts, and then answers with the files in conflict instead of failing. */
export const orConflicts = async (git, phrases, step) => {
  try {
    await step();
    return { success: true, conflict: false };
  } catch (error) {
    if (!mentions(error, phrases)) throw error;
    const status = await readStatus(git).catch(() => null);
    return { success: false, conflict: true, conflictFiles: status?.conflicted ?? [] };
  }
};

export async function isGitRepository(directory) {
  const directoryPath = normalizeDirectoryPath(directory);
  if (!directoryPath || !fs.existsSync(directoryPath)) return false;
  return (await runGitCommand(directoryPath, ['rev-parse', '--git-dir'])).success;
}

/**
 * Makes an existing folder a Git repository. A folder that already holds its
 * own `.git` is left alone (`created: false`), so a retry after a partial
 * failure is safe. Only the folder's own `.git` counts: a new project inside
 * another repository's tree still gets a repository of its own.
 */

export async function initRepository(directory) {
  const directoryPath = normalizeDirectoryPath(directory);
  if (!directoryPath) throw new Error('Folder path is required');
  const stats = await fsp.stat(directoryPath).catch(() => null);
  if (!stats) throw new Error('Folder does not exist');
  if (!stats.isDirectory()) throw new Error('Path is not a folder');
  if (fs.existsSync(path.join(directoryPath, '.git'))) return { created: false };
  await runGitCommandOrThrow(directoryPath, ['init'], 'Failed to initialize Git repository');
  return { created: true };
}

/** The entries of `git diff --numstat -z`: `<added>\t<deleted>\t<path>`, with `-` for both counts of a binary file. */
export const parseNumstat = (raw) => {
  const fields = raw.split('\0');
  const entries = [];
  while (fields.length > 0) {
    const [, added, deleted, name] = fields.shift().match(/^(\d+|-)\t(\d+|-)\t([^]*)$/) ?? [];
    if (added === undefined) continue;
    // A rename has no name here; the old and the new one follow.
    const from = name ? null : fields.shift();
    entries.push({
      path: name || fields.shift(),
      from,
      insertions: parseInt(added, 10) || 0,
      deletions: parseInt(deleted, 10) || 0,
      isBinary: added === '-' && deleted === '-',
    });
  }
  return entries;
};

const readGitInternalFile = async ({ repoRoot, git }, gitPath) => {
  const internalPath = await rawOrEmpty(git, ['rev-parse', '--git-path', gitPath]);
  return internalPath ? fsp.readFile(path.resolve(repoRoot, internalPath), 'utf8').catch(() => '') : '';
};

/** The merge under way: the commit being merged in and the prepared message. */
export const readMerge = async (context) => {
  const head = await rawOrEmpty(context.git, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
  return head ? { head, message: await readGitInternalFile(context, 'MERGE_MSG') } : null;
};

export const readRebase = async (context) => {
  for (const folder of ['rebase-merge', 'rebase-apply']) {
    const headName = trimmed(await readGitInternalFile(context, `${folder}/head-name`)).replace('refs/heads/', '');
    const onto = trimmed(await readGitInternalFile(context, `${folder}/onto`)).slice(0, 7);
    if (headName || onto) return { headName, onto };
  }
  return null;
};
