import fs from 'fs';
import path from 'path';
import { isPathInside } from '../path-inside.js';
import {
  createGit,
  createKeyedQueue,
  fsp,
  linesOf,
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

/** Runs a Git step that may stop on conflicts, and then answers with the files in conflict instead of failing. */
export const orConflicts = async (git, phrases, step) => {
  try {
    await step();
    return { success: true, conflict: false };
  } catch (error) {
    if (!mentions(error, phrases)) throw error;
    const status = await git.status().catch(() => null);
    return { success: false, conflict: true, conflictFiles: status?.conflicted || [] };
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

/** The lines of `git diff --numstat`: `<added>\t<deleted>\t<path>`, with `-` for both counts of a binary file. */
export const parseNumstat = (raw) => linesOf(raw).flatMap((line) => {
  const [added, deleted, ...pathParts] = line.split('\t');
  const filePath = pathParts.join('\t');
  if (!filePath) return [];
  return [{
    path: filePath,
    insertions: parseInt(added, 10) || 0,
    deletions: parseInt(deleted, 10) || 0,
    isBinary: added === '-' && deleted === '-',
  }];
});

/** The new name in numstat's `old => new` and `src/{old => new}/file`. */
export const renamedPath = (filePath) => {
  const [, prefix, destination, suffix] = filePath.match(/^(.*)\{[^{}]*\s=>\s([^{}]*)\}(.*)$/) ?? [];
  if (destination !== undefined) return `${prefix}${destination}${suffix}`.replace(/\/+/g, '/');
  return filePath.split(' => ').pop().trim();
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
