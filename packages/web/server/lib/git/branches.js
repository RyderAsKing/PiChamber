import {
  createKeyedQueue,
  isNotGitRepositoryError,
  linesOf,
  messageOf,
  rawOrEmpty,
  runGitCommandOrThrow,
  trimmed,
  trimmedList,
} from './command.js';
import {
  canonicalPath,
  createRepositoryGitContext,
  localBranchExists,
  mentions,
  orConflicts,
  readMerge,
} from './repository.js';

const branchCheckouts = createKeyedQueue();

export async function pull(directory, options = {}) {
  const { git } = await createRepositoryGitContext(directory);
  const remote = trimmed(options.remote);
  // simple-git only includes the remote when both remote and branch are provided.
  // Resolve the current branch so selecting a remote in the UI really runs `git pull <remote> <branch>`.
  const branch = trimmed(options.branch) || (remote && trimmed((await git.status()).current));

  const { summary, files, insertions, deletions } = await git.pull(remote || 'origin', branch || undefined, options.rebase === true ? ['--rebase'] : []);
  return { success: true, summary, files, insertions, deletions };
}

const isMissingUpstreamError = (error) => (
  /no upstream|set[- ]upstream/i.test(String(error?.message || error?.stderr || ''))
);

const pushError = (error) => new Error(
  trimmedList([error?.message, error?.stderr, error?.stdout])[0] || 'Failed to push to remote'
);

export async function push(directory, options = {}) {
  const { git } = await createRepositoryGitContext(directory);
  const { branch } = options;
  const remote = trimmed(options.remote);
  const pushTo = async (remoteName, branchName, pushOptions) => {
    const { pushed, repo, ref } = await git.push(remoteName, branchName, pushOptions);
    return { success: true, pushed, repo, ref };
  };
  const publish = (remoteName, branchName) => pushTo(remoteName, branchName, ['--set-upstream']);

  try {
    if (!remote && !branch) {
      await git.push();
      return { success: true, pushed: [], repo: directory, ref: null };
    }

    // If caller didn't specify a branch, this is the common "Push"/"Commit & Push" path.
    // When there's no upstream yet (typical for freshly-created worktree branches), publish it on first push.
    const status = branch ? null : await git.status().catch((error) => {
      console.warn('Failed to read git status before push:', error);
    });
    if (status?.current && !status.tracking) return await publish(remote, status.current);
    return await pushTo(remote || 'origin', branch, options.options?.includes?.('--set-upstream') ? ['--set-upstream'] : []);
  } catch (error) {
    // Last-resort fallback: retry with upstream if the error suggests it's missing.
    if (!isMissingUpstreamError(error)) throw pushError(error);
    try {
      const target = branch || (await git.status()).current;
      const remotes = remote || branch ? [] : (await git.getRemotes()).map((entry) => entry.name);
      const targetRemote = remote || (branch || remotes.includes('origin') ? 'origin' : remotes[0]);
      if (!target || !targetRemote) throw error;
      return await publish(targetRemote, target);
    } catch (fallbackError) {
      throw pushError(fallbackError);
    }
  }
}

export async function fetch(directory, options = {}) {
  const { git } = await createRepositoryGitContext(directory);
  // Raw, because simple-git drops the remote when no branch is given with it.
  await git.raw(['fetch', trimmed(options.remote) || 'origin', ...trimmedList([options.branch])]);
  return { success: true };
}

export async function getBranches(directory) {
  const { git } = await createRepositoryGitContext(directory);
  const { all, current, branches } = await git.branch();
  const isRemote = (branch) => branch.startsWith('remotes/');
  return {
    all: [
      ...all.filter((branch) => !isRemote(branch)),
      ...await filterActiveRemoteBranches(git, all.filter(isRemote)),
    ],
    current,
    branches,
    defaultBranches: await getRemoteDefaultBranches(git),
  };
}

async function getRemoteDefaultBranches(git) {
  const refs = linesOf(await rawOrEmpty(git, ['for-each-ref', '--format=%(refname) %(symref)', 'refs/remotes']));
  const defaults = Object.fromEntries(refs.flatMap((line) => {
    const [, remote, branch] = line.match(/^refs\/remotes\/([^/ ]+)\/HEAD refs\/remotes\/\1\/(.+)$/) ?? [];
    return remote ? [[remote, branch]] : [];
  }));

  // `remote/HEAD` is written by clone and by `git remote set-head`; a remote
  // added by hand may never have one. Without this the caller falls back to
  // guessing main/master/develop, which is exactly the guess this data exists
  // to replace — so ask the remote itself, but only for the remotes that are
  // actually missing an answer.
  const remotes = await git.getRemotes().catch(() => []);
  await Promise.all(remotes.filter(({ name }) => name && !defaults[name]).map(async ({ name }) => {
    // Unreachable or refusing: no answer is better than a guessed one.
    const output = await rawOrEmpty(git, ['ls-remote', '--symref', name, 'HEAD']);
    const [, branch] = output.match(/^ref:\s+refs\/heads\/(.+?)\s+HEAD$/m) ?? [];
    if (branch) defaults[name] = branch;
  }));
  return defaults;
}

async function filterActiveRemoteBranches(git, remoteBranches) {
  try {
    const activeBranches = new Set();
    // A remote that did not answer says nothing about its branches. Dropping
    // them would turn "we could not ask" into "these branches are gone", and
    // callers use this list to decide whether a base branch exists at all — so
    // offline would silently remove comparisons that work perfectly well
    // against the local remote-tracking refs.
    const unreachableRemotes = new Set();

    await Promise.all((await git.getRemotes()).map(async ({ name }) => {
      try {
        for (const line of linesOf(await git.raw(['ls-remote', '--heads', name]))) {
          const [, branch] = line.split('\trefs/heads/');
          if (branch) activeBranches.add(`remotes/${name}/${branch}`);
        }
      } catch {
        unreachableRemotes.add(name);
      }
    }));

    return remoteBranches.filter((branch) => activeBranches.has(branch) || unreachableRemotes.has(branch.split('/')[1]));
  } catch (error) {
    console.warn('Failed to filter active remote branches, returning all:', error.message);
    return remoteBranches;
  }
}

export async function createBranch(directory, branchName, options = {}) {
  const { git } = await createRepositoryGitContext(directory);
  await git.checkoutBranch(branchName, options.startPoint || 'HEAD');
  return { success: true, branch: branchName };
}

const readCurrentLocalBranch = async (git) => (
  await rawOrEmpty(git, ['symbolic-ref', '--quiet', '--short', 'HEAD']) || null
);

const checkoutBranchError = (message, code, currentBranch) => (
  Object.assign(new Error(message), { code, statusCode: 409, currentBranch })
);

export async function checkoutBranch(directory, branchName, options = {}) {
  const { git, repoRoot } = await createRepositoryGitContext(directory);
  return branchCheckouts.run(await canonicalPath(repoRoot), async () => {
    const previousBranch = await readCurrentLocalBranch(git);
    const { expectedCurrent, localOnly } = options;

    if (Object.hasOwn(options, 'expectedCurrent') && previousBranch !== (expectedCurrent ?? null)) {
      throw checkoutBranchError(
        `The current branch changed from ${expectedCurrent ?? 'detached HEAD'} to ${previousBranch ?? 'detached HEAD'}.`,
        'BRANCH_CHANGED',
        previousBranch,
      );
    }

    if (localOnly === true && !await localBranchExists(repoRoot, branchName)) {
      throw checkoutBranchError(`Local branch ${branchName} no longer exists.`, 'BRANCH_NOT_FOUND', previousBranch);
    }

    try {
      await git.checkout(branchName);
    } catch (error) {
      throw checkoutBranchError(messageOf(error), 'CHECKOUT_FAILED', await readCurrentLocalBranch(git));
    }

    const currentBranch = await readCurrentLocalBranch(git);
    if (localOnly === true && currentBranch !== branchName) {
      throw checkoutBranchError(`Git did not finish checking out ${branchName}.`, 'CHECKOUT_NOT_CONFIRMED', currentBranch);
    }

    return { success: true, branch: branchName, previousBranch, currentBranch };
  });
}

export async function getRemotes(directory) {
  try {
    const { git } = await createRepositoryGitContext(directory);
    const remotes = await git.getRemotes(true);
    return remotes.map(({ name, refs }) => ({ name, fetchUrl: refs.fetch, pushUrl: refs.push }));
  } catch (error) {
    if (isNotGitRepositoryError(error)) return [];
    throw error;
  }
}

export async function rebase(directory, options = {}) {
  const { git } = await createRepositoryGitContext(directory);
  if (!options.onto) throw new Error('onto parameter is required for rebase');
  return orConflicts(git, ['conflict', 'could not apply'], () => git.rebase([options.onto]));
}

export async function abortRebase(directory) {
  const { git } = await createRepositoryGitContext(directory);
  await git.rebase(['--abort']);
  return { success: true };
}

export async function merge(directory, options = {}) {
  const { git } = await createRepositoryGitContext(directory);
  if (!options.branch) throw new Error('branch parameter is required for merge');
  return orConflicts(git, ['conflict', 'automatic merge failed'], () => git.merge([options.branch]));
}

export async function abortMerge(directory) {
  const { git } = await createRepositoryGitContext(directory);
  await git.merge(['--abort']);
  return { success: true };
}

const UNRESOLVED_CONFLICTS = ['conflict', 'needs merge', 'unmerged', 'fix conflicts'];

/** Takes the message Git prepared. Not simple-git: it refuses GIT_EDITOR. */
const runWithoutEditor = (repoRoot, args, fallbackMessage) => (
  runGitCommandOrThrow(repoRoot, args, fallbackMessage, { GIT_EDITOR: 'true' })
);

export async function continueRebase(directory) {
  const { git, repoRoot } = await createRepositoryGitContext(directory);
  const step = (action) => runWithoutEditor(repoRoot, ['rebase', action], 'Failed to continue rebase');
  try {
    return await orConflicts(git, UNRESOLVED_CONFLICTS, () => step('--continue'));
  } catch (error) {
    if (!mentions(error, ['nothing to commit', 'no changes'])) throw error;
    // The resolution left this commit empty. The commit after it may conflict too.
    return await orConflicts(git, UNRESOLVED_CONFLICTS, () => step('--skip'));
  }
}

export async function continueMerge(directory) {
  const { git, repoRoot } = await createRepositoryGitContext(directory);
  const { conflicted } = await git.status();
  if (conflicted?.length > 0) return { success: false, conflict: true, conflictFiles: conflicted };
  try {
    return await orConflicts(git, UNRESOLVED_CONFLICTS, () => (
      runWithoutEditor(repoRoot, ['commit', '--no-edit'], 'Failed to continue merge')
    ));
  } catch (error) {
    // Every conflict may have been resolved to our side, which leaves nothing to commit.
    if (!mentions(error, ['nothing to commit', 'no changes added'])) throw error;
    return { success: true, conflict: false };
  }
}

export async function getConflictDetails(directory) {
  const context = await createRepositoryGitContext(directory);
  const { git } = context;
  const merge = await readMerge(context);
  const rebaseHead = merge ? '' : await rawOrEmpty(git, ['rev-parse', '--verify', '--quiet', 'REBASE_HEAD']);

  let headInfo = '';
  if (merge) headInfo = `MERGE_HEAD: ${merge.head}\n${merge.message}`;
  if (rebaseHead) headInfo = `REBASE_HEAD: ${rebaseHead}`;

  return {
    statusPorcelain: await rawOrEmpty(git, ['status', '--porcelain']),
    unmergedFiles: linesOf(await rawOrEmpty(git, ['diff', '--name-only', '--diff-filter=U'])),
    diff: await rawOrEmpty(git, ['diff']),
    headInfo: headInfo.trim(),
    operation: rebaseHead ? 'rebase' : 'merge',
  };
}
