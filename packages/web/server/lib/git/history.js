import path from 'path';
import { isPathInside } from '../path-inside.js';
import { linesOf, rawOrEmpty, runGitCommand, unique } from './command.js';
import {
  createRepositoryGitContext,
  orConflicts,
  parseNumstat,
  resolveGitFileContext,
  toGitPath,
} from './repository.js';

const assertCommitHash = (hash) => {
  if (typeof hash !== 'string' || !/^[0-9a-fA-F]{7,40}$/.test(hash)) throw new Error('Invalid commit hash');
};

export async function checkoutCommit(directory, hash) {
  assertCommitHash(hash);
  const { git } = await createRepositoryGitContext(directory);
  await git.checkout(hash);
  return { success: true };
}

export async function cherryPick(directory, hash) {
  assertCommitHash(hash);
  const { git } = await createRepositoryGitContext(directory);
  return orConflicts(git, ['conflict', 'patch does not apply'], () => git.raw(['cherry-pick', hash]));
}

export async function revertCommit(directory, hash) {
  assertCommitHash(hash);
  const { git } = await createRepositoryGitContext(directory);
  return orConflicts(git, ['conflict', 'revert failed'], () => git.raw(['revert', '--no-commit', hash]));
}

export async function resetToCommit(directory, hash, mode, force = false) {
  assertCommitHash(hash);
  const { git } = await createRepositoryGitContext(directory);
  if (mode === 'hard' && !force && !(await git.status()).isClean()) {
    throw new Error('Cannot hard reset: uncommitted changes in working tree. Stash or commit first, or use force.');
  }
  await git.raw(['reset', `--${mode}`, hash]);
  return { success: true };
}

export async function resolveBaseRefForLog(from, checkRef) {
  const normalized = typeof from === 'string' ? from.trim() : '';
  if (!normalized) return undefined;
  if (await checkRef(normalized)) return normalized;
  return await checkRef(`refs/remotes/origin/${normalized}`) ? `origin/${normalized}` : normalized;
}

const readLogRecords = async (git, args) => {
  const raw = await git.raw([
    'log',
    '--date=iso',
    '--pretty=format:%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%ad%x1f%s%x1f%D',
    '--shortstat',
    ...args,
  ]);
  return raw.split('\x1e').flatMap((record) => {
    const [header = '', ...statLines] = record.trim().split('\n');
    const [hash, parents = '', authorName = '', authorEmail = '', date = '', message = '', refs = ''] = header.split('\x1f');
    if (!hash) return [];
    const stats = statLines.join('\n');
    const count = (pattern) => parseInt(stats.match(pattern)?.[1] ?? '0', 10);
    return [{
      hash,
      date,
      message,
      refs: refs.trim(),
      body: '',
      author_name: authorName,
      author_email: authorEmail,
      filesChanged: count(/(\d+)\s+files?\s+changed/),
      insertions: count(/(\d+)\s+insertions?\(\+\)/),
      deletions: count(/(\d+)\s+deletions?\(-\)/),
      parents: parents.split(' ').filter(Boolean),
    }];
  });
};

export async function getLog(directory, options = {}) {
  const context = await createRepositoryGitContext(directory);
  const { git } = context;
  const maxCount = options.maxCount || 50;

  if (options.all) {
    const all = await readLogRecords(git, [`--max-count=${maxCount}`, '--all', '--topo-order']);
    return { all, latest: all[0] || null, total: all.length };
  }

  const file = options.file ? (await resolveGitFileContext(context, options.file)).repoPath : undefined;
  // Prefer the local ref; fall back to origin/<from> only when the local ref
  // cannot be resolved (e.g. user has never checked out the base branch).
  const from = await resolveBaseRefForLog(options.from, async (ref) => Boolean(await rawOrEmpty(git, ['rev-parse', '--verify', ref])));
  const { to } = options;
  const baseLog = await git.log({ maxCount, from, to, file });
  const range = from ? `${from}..${to || 'HEAD'}` : to;
  const records = await readLogRecords(git, [`--max-count=${maxCount}`, ...(range ? [range] : []), ...(file ? ['--', file] : [])]);
  const recordByHash = new Map(records.map((record) => [record.hash, record]));

  const all = baseLog.all.map((entry) => {
    const { filesChanged = 0, insertions = 0, deletions = 0, parents = [] } = recordByHash.get(entry.hash) ?? {};
    return {
      hash: entry.hash,
      date: entry.date,
      message: entry.message,
      refs: entry.refs || '',
      body: entry.body || '',
      author_name: entry.author_name,
      author_email: entry.author_email,
      filesChanged,
      insertions,
      deletions,
      parents,
    };
  });
  return { all, latest: all[0] || null, total: baseLog.total };
}

/** The new name in numstat's `old => new` and `src/{old => new}/file`. */
const renamedPath = (filePath) => {
  const [, prefix, destination, suffix] = filePath.match(/^(.*)\{[^{}]*\s=>\s([^{}]*)\}(.*)$/) ?? [];
  if (destination !== undefined) return `${prefix}${destination}${suffix}`.replace(/\/+/g, '/');
  return filePath.split(' => ').pop().trim();
};

export async function getCommitFiles(directory, commitHash) {
  const { git } = await createRepositoryGitContext(directory);
  const entries = parseNumstat(await git.raw(['show', '--numstat', '--format=', commitHash]));

  const statusByPath = new Map();
  for (const line of linesOf(await rawOrEmpty(git, ['show', '--name-status', '--format=', commitHash]))) {
    const [, status, paths] = line.match(/^([AMDRC])\d*\t(.+)$/) ?? [];
    // A rename or copy names both paths; the numbers are listed under the new one.
    if (status) statusByPath.set(paths.split('\t').pop(), status);
  }

  return {
    files: entries.map((entry) => ({
      ...entry,
      changeType: statusByPath.get(renamedPath(entry.path))
        ?? statusByPath.get(entry.path)
        ?? (entry.path.includes(' => ') ? 'R' : 'M'),
    })),
  };
}

export async function getCommitFileDiff(directory, hash, filePath, isBinary) {
  if (isBinary) return { original: '', modified: '', isBinary: true };

  const { directoryPath, repoRoot } = await createRepositoryGitContext(directory);
  const candidates = unique([path.resolve(repoRoot, filePath), path.resolve(directoryPath, filePath)])
    .filter((candidate) => candidate !== repoRoot && isPathInside(repoRoot, candidate))
    .map((candidate) => toGitPath(path.relative(repoRoot, candidate)));

  for (const candidate of candidates) {
    const [original, modified] = await Promise.all([`${hash}^`, hash].map((revision) => (
      runGitCommand(repoRoot, ['show', `${revision}:${candidate}`])
    )));
    if (original.success || modified.success) {
      // A file the commit added or deleted exists on one side only.
      return {
        original: original.success ? original.stdout : '',
        modified: modified.success ? modified.stdout : '',
        isBinary: false,
      };
    }
  }
  throw new Error('Invalid file path');
}
