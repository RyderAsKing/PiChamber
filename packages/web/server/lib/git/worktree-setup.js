import fs from 'fs';
import path from 'path';
import {
  GIT_OUTPUT_MAX_BYTES,
  buildGitEnv,
  createKeyedQueue,
  execFileAsync,
  fsp,
  messageOf,
  normalizeDirectoryPath,
  parseGitErrorText,
  runGitCommand,
  runGitCommandOrThrow,
  trimmed,
} from './command.js';

export const worktreeBootstrapState = new Map();

const GIT_NULL_REF = '0'.repeat(40);

const WORKTREE_INDEX_LOCK_RETRY_DELAY_MS = 250;

const WORKTREE_INDEX_LOCK_STALE_DELAY_MS = 750;

export const worktreeBootstraps = createKeyedQueue();

export const bootstrapStateKey = (directory) => {
  const normalized = normalizeDirectoryPath(directory);
  return normalized ? path.resolve(normalized) : '';
};

const createWorktreeBootstrapState = (status, phase, error = null) => ({
  status,
  phase,
  error: trimmed(error) || null,
  updatedAt: Date.now(),
});

export const setWorktreeBootstrapState = (directory, status, phase, error) => {
  const state = createWorktreeBootstrapState(status, phase, error);
  worktreeBootstrapState.set(bootstrapStateKey(directory), state);
  return state;
};

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const isIndexLockError = (result) => (
  /index\.lock['"]?: File exists|another git process seems to be running/i.test(result.message)
);

const getWorktreeIndexLockPath = async (directory) => {
  const value = trimmed((await runGitCommand(directory, ['rev-parse', '--git-path', 'index.lock'])).stdout);
  return value ? path.resolve(directory, value) : null;
};

const getFileIdentity = async (filePath) => {
  try {
    const stat = await fsp.stat(filePath);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const formatWorktreePopulateError = (message) => {
  const text = trimmed(message) || 'Failed to populate worktree';
  if (!/file ?name too long/i.test(text)) return text;
  return [
    text,
    'The worktree checkout path exceeds this system\'s path-length limit.',
    'PiChamber enables Git `core.longpaths` for worktree population; if this still fails on Windows, enable OS long paths (LongPathsEnabled) or open the repository from a shorter absolute path.',
  ].join('\n');
};

export const ensureWorktreeLongpaths = async (directory) => {
  const current = await runGitCommand(directory, ['config', '--get', 'core.longpaths']);
  if (trimmed(current.stdout).toLowerCase() === 'true') return;
  // Local config is shared across linked worktrees via the common git dir, so
  // subsequent PiChamber and CLI git operations in this repo also get long
  // path support. Failures here are non-fatal: populate still passes
  // `-c core.longpaths=true` on reset.
  await runGitCommand(directory, ['config', 'core.longpaths', 'true']);
};

export const populateWorktreeWithLockRecovery = async (directory) => {
  await ensureWorktreeLongpaths(directory);

  // PiChamber places managed worktrees under its application data path
  // (`<PICHAMBER_DATA_DIR>/worktree/<40-char project id>/<name>/`). On
  // Windows that prefix plus a deeply nested repo file routinely exceeds
  // MAX_PATH (260). Git can check those paths out when core.longpaths is
  // enabled; without it, `git reset --hard` during bootstrap fails with
  // "Filename too long" and leaves a half-populated worktree (issue #2746).
  // Answers whether it worked; false means the index lock was in the way.
  const populate = async ({ lockIsFatal = false } = {}) => {
    const result = await runGitCommand(directory, ['-c', 'core.longpaths=true', 'reset', '--hard']);
    if (!result.success && (lockIsFatal || !isIndexLockError(result))) {
      throw new Error(formatWorktreePopulateError(result.message));
    }
    return result.success;
  };

  if (await populate()) return;
  await wait(WORKTREE_INDEX_LOCK_RETRY_DELAY_MS);
  if (await populate()) return;

  // A lock that does not change while we wait was left behind by a Git that is gone.
  const lockPath = await getWorktreeIndexLockPath(directory);
  const identity = lockPath && await getFileIdentity(lockPath);
  await wait(WORKTREE_INDEX_LOCK_STALE_DELAY_MS);
  if (await populate({ lockIsFatal: !identity })) return;
  if (await getFileIdentity(lockPath) === identity) {
    await fsp.rm(lockPath, { force: true });
  }
  await populate({ lockIsFatal: true });
};

// Worktrees are created with `git worktree add --no-checkout` and populated
// with `git reset --hard`, neither of which runs git's post-checkout hook —
// git only runs it for checkouts, clone, and worktree add *without*
// --no-checkout. Invoke the hook explicitly after population to restore git's
// checkout semantics: git passes the previous HEAD (null ref for a brand-new
// worktree), the new HEAD, and flag 1 for a branch checkout, and runs the hook
// from the worktree top-level.
const runPostCheckoutHook = async (directory) => {
  const ask = async (...args) => trimmed((await runGitCommand(directory, ['rev-parse', ...args])).stdout);
  const hookDirectory = await ask('--git-path', 'hooks');
  if (!hookDirectory) return;

  // `core.hooksPath` may be relative to the worktree.
  const hookPath = path.resolve(directory, normalizeDirectoryPath(hookDirectory), 'post-checkout');
  try {
    if (!(await fsp.stat(hookPath)).isFile()) return;
    if (process.platform !== 'win32') await fsp.access(hookPath, fs.constants.X_OK);
  } catch {
    // Missing or non-executable hooks are skipped, matching git.
    return;
  }

  const [head, gitDir] = await Promise.all([ask('--verify', 'HEAD'), ask('--absolute-git-dir')]);
  if (!head || !gitDir) return;

  try {
    await execFileAsync(hookPath, [GIT_NULL_REF, head, '1'], {
      cwd: directory,
      env: { ...(await buildGitEnv()), GIT_DIR: gitDir, GIT_WORK_TREE: path.resolve(directory) },
      windowsHide: true,
    });
  } catch (error) {
    // A failing hook must not fail worktree creation or session bootstrap:
    // warn and continue.
    console.warn(`[GitService] post-checkout hook failed in worktree ${directory}: ${messageOf(error)}`);
  }
};

const runWorktreeStartCommand = async (directory, startCommand) => {
  const command = trimmed(startCommand);
  if (!command) return;
  const [shell, flag] = process.platform === 'win32' ? ['cmd', '/c'] : ['bash', '-lc'];
  try {
    await execFileAsync(shell, [flag, command], {
      cwd: directory,
      env: await buildGitEnv(),
      windowsHide: true,
      maxBuffer: GIT_OUTPUT_MAX_BYTES,
    });
  } catch (error) {
    console.warn('Worktree start command failed:', parseGitErrorText(error));
    throw new Error('Worktree setup command failed');
  }
};

export const queueWorktreeBootstrap = ({ directory, primaryWorktree, localBranch, upstream, startCommand }) => {
  void worktreeBootstraps.run(bootstrapStateKey(directory), async () => {
    let phase = 'directory-created';
    try {
      await populateWorktreeWithLockRecovery(directory);
      await runPostCheckoutHook(directory);
      if (upstream) {
        await fetchRemoteBranchRef(primaryWorktree, upstream).catch(() => undefined);
        await setUpstream(directory, localBranch, upstream).catch((error) => {
          console.warn('Worktree upstream configuration failed:', messageOf(error));
        });
      }
      phase = 'git-ready';
      setWorktreeBootstrapState(directory, 'pending', phase);
      await runWorktreeStartCommand(directory, startCommand);
      setWorktreeBootstrapState(directory, 'ready', 'setup-ready');
    } catch (error) {
      setWorktreeBootstrapState(directory, 'failed', phase, messageOf(error));
      console.warn('Worktree bootstrap task failed:', messageOf(error));
    }
  });
};

export const fetchRemoteBranchRef = (primaryWorktree, { remote, branch }) => runGitCommandOrThrow(
  primaryWorktree,
  ['fetch', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`],
  `Failed to fetch ${remote}/${branch}`
);

const setUpstream = async (cwd, localBranch, { remote, branch }) => {
  const linked = await runGitCommand(cwd, ['branch', `--set-upstream-to=${remote}/${branch}`, localBranch]);
  if (linked.success) return;
  // Git links only a remote branch it has fetched; the settings alone work as soon as it has.
  for (const [key, value] of [['remote', remote], ['merge', `refs/heads/${branch}`]]) {
    const setting = `branch.${localBranch}.${key}`;
    await runGitCommandOrThrow(cwd, ['config', setting, value], `Failed to set ${setting}`);
  }
};

export async function getWorktreeBootstrapStatus(directory) {
  const key = bootstrapStateKey(directory);
  if (!key) throw new Error('Worktree directory is required');
  return worktreeBootstrapState.get(key) ?? createWorktreeBootstrapState('ready', 'setup-ready');
}
