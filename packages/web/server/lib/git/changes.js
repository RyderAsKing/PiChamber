import path from 'path';
import { isPathInside } from '../path-inside.js';
import { fsp, linesOf, rawOrEmpty, requireGitDirectory, succeeds, trimmed, trimmedList, unique } from './command.js';
import {
  createRepositoryGitContext,
  isMissingPathspecError,
  readStatus,
  resolveGitFileContext,
  resolveRepoPaths,
  withGitIndexMutationQueue,
} from './repository.js';

export async function revertFile(directory, filePath, options = {}) {
  return withGitIndexMutationQueue(directory, async () => {
    const context = await createRepositoryGitContext(directory);
    const { git } = context;
    const { absolutePath, repoPath } = await resolveGitFileContext(context, filePath);

    if (!await succeeds(git, ['ls-files', '--error-unmatch', '--', repoPath])) {
      if (!await succeeds(git, ['clean', '-f', '-d', '--', repoPath])) {
        await fsp.rm(absolutePath, { recursive: true, force: true });
      }
      return;
    }

    // `restore` needs Git 2.23; the older commands do the same.
    if (options.scope !== 'working') {
      await git.raw(['restore', '--staged', '--', repoPath])
        .catch(() => git.raw(['reset', 'HEAD', '--', repoPath]))
        .catch(() => undefined);
    }
    await git.raw(['restore', '--', repoPath]).catch(() => git.raw(['checkout', '--', repoPath]));
  });
}

const STASH_COUNT_CONCURRENCY = 4;

export async function listStashes(directory) {
  const { git } = await createRepositoryGitContext(directory);
  return linesOf(await git.raw(['stash', 'list', '--format=%gd%x1f%gs%x1f%cr%x1f%H'])).map((line) => {
    const [ref, message = '', relativeTime = '', hash = ''] = line.split('\x1f');
    return { ref, message, relativeTime, hash };
  });
}

export async function countStashFiles(directory, refs = []) {
  const { git } = await createRepositoryGitContext(directory);
  const pending = unique(trimmedList(Array.isArray(refs) ? refs : []));
  const counts = {};
  const worker = async () => {
    while (pending.length > 0) {
      const ref = pending.shift();
      counts[ref] = linesOf(await rawOrEmpty(git, ['stash', 'show', '--name-only', ref])).length;
    }
  };
  await Promise.all(Array.from({ length: STASH_COUNT_CONCURRENCY }, worker));
  return counts;
}

const stashRef = (options) => trimmed(options?.ref) || 'stash@{0}';

export async function stashPush(directory, options = {}) {
  const { git } = await createRepositoryGitContext(directory);
  const message = trimmed(options.message) || `PiChamber stash ${new Date().toISOString()}`;
  const output = trimmed(await git.raw(['stash', 'push', '--include-untracked', '-m', message]));
  return { success: true, created: !/no local changes/i.test(output), message, output };
}

export async function stashApply(directory, options = {}) {
  const { git } = await createRepositoryGitContext(directory);
  const ref = stashRef(options);
  // Prefer --index so the staged/unstaged split captured in the stash is restored
  // faithfully. Fall back to a plain apply when the index can't be reinstated
  // cleanly (e.g. conflicts), which is the prior behavior.
  await git.raw(['stash', 'apply', '--index', ref]).catch(() => git.raw(['stash', 'apply', ref]));
  return { success: true, ref };
}

export async function stashDrop(directory, options = {}) {
  const { git } = await createRepositoryGitContext(directory);
  const ref = stashRef(options);
  await git.raw(['stash', 'drop', ref]);
  return { success: true, ref };
}

export async function stashPop(directory, options = {}) {
  await stashApply(directory, options);
  return stashDrop(directory, options);
}

/** Names as they are: a space at either end is part of one. */
const namesIn = (paths) => unique(paths.filter((name) => typeof name === 'string' && name));

const requireFilePaths = (directory, paths) => {
  const filePaths = namesIn(Array.isArray(paths) ? paths : [paths]);
  if (filePaths.length === 0) {
    throw new Error('path is required');
  }
  const root = path.resolve(requireGitDirectory(directory));
  const outside = filePaths.find((filePath) => !isPathInside(root, path.resolve(root, filePath)));
  if (outside !== undefined) throw new Error(`Path is outside repository: ${outside}`);
  return filePaths;
};

export async function stageFiles(directory, paths) {
  const filePaths = requireFilePaths(directory, paths);
  await withGitIndexMutationQueue(directory, async () => {
    const context = await createRepositoryGitContext(directory);
    const { git } = context;
    const repoPaths = await resolveRepoPaths(context, filePaths);
    await git.raw(['add', '--', ...repoPaths]).catch(async (error) => {
      if (!isMissingPathspecError(error)) throw error;

      // During rapid stage/unstage toggling the optimistic UI can request staging a
      // path that a prior queued mutation already staged (most visibly a deletion,
      // whose file is gone from the working tree). `git add` aborts the whole batch
      // on a single unmatched pathspec, so retry per-path and skip the ones already
      // in their target state rather than failing the entire "stage all".
      for (const repoPath of repoPaths) {
        await git.raw(['add', '--', repoPath]).catch((pathError) => {
          if (!isMissingPathspecError(pathError)) throw pathError;
        });
      }
    });
  });
}

export async function unstageFiles(directory, paths) {
  const filePaths = requireFilePaths(directory, paths);
  await withGitIndexMutationQueue(directory, async () => {
    const context = await createRepositoryGitContext(directory);
    const repoPaths = await resolveRepoPaths(context, filePaths);
    await context.git.raw(['restore', '--staged', '--', ...repoPaths])
      .catch(() => context.git.raw(['reset', 'HEAD', '--', ...repoPaths]));
  });
}

export async function commit(directory, message, options = {}) {
  return withGitIndexMutationQueue(directory, async () => {
    const context = await createRepositoryGitContext(directory);
    const { git } = context;
    const requestedFiles = namesIn(Array.isArray(options.files) ? options.files : []);
    // Callers that name the files to stage commit the index as it then is, not whole files.
    const filesToStage = Array.isArray(options.stageFiles) ? namesIn(options.stageFiles) : null;
    let committedPaths;
    let temporarilyUnstaged = [];

    try {
      if (options.addAll) {
        await git.add('.');
      } else if (requestedFiles.length > 0) {
        const status = await readStatus(git);
        const changed = new Map(status.files.map((file) => [file.path, file]));
        const selected = (await resolveRepoPaths(context, requestedFiles)).filter((filePath) => changed.has(filePath));
        if (selected.length === 0) {
          throw new Error('No selected files are available to commit. Refresh git status and try again.');
        }

        let needingAdd;
        if (filesToStage) {
          needingAdd = (await resolveRepoPaths(context, filesToStage)).filter((filePath) => changed.has(filePath));
          temporarilyUnstaged = status.files
            .filter((file) => !['', '?'].includes(trimmed(file.index)) && !selected.includes(file.path))
            .map((file) => file.path);
          if (temporarilyUnstaged.length > 0) {
            await git.raw(['restore', '--staged', '--', ...temporarilyUnstaged]);
          }
        } else {
          committedPaths = selected;
          needingAdd = selected.filter((filePath) => {
            const { index, working_dir: workingDir } = changed.get(filePath);
            return index === ' ' || workingDir !== ' ';
          });
        }
        if (needingAdd.length > 0) await git.raw(['add', '--', ...needingAdd]);
      }

      const result = await git.commit(message, committedPaths).catch((error) => {
        if (!committedPaths || !isMissingPathspecError(error)) throw error;
        // Fallback for deleted/stale selections: commit currently staged changes.
        return git.commit(message);
      });
      return { success: true, commit: result.commit, branch: result.branch, summary: result.summary };
    } finally {
      if (temporarilyUnstaged.length > 0) {
        await git.raw(['add', '--', ...temporarilyUnstaged]).catch((error) => {
          console.error('Failed to restore temporarily unstaged files:', error);
        });
      }
    }
  });
}
