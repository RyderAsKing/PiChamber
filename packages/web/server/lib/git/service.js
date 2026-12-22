import simpleGit from 'simple-git';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { resolvePiChamberDataPath } from '../pichamber-data-dir.js';
import { createWorktreeIdStore, ownWorktreeId } from '../pi/sandbox/worktree-ids.js';

const fsp = fs.promises;
const execFileAsync = promisify(execFile);
const gpgconfCandidates = ['gpgconf', '/opt/homebrew/bin/gpgconf', '/usr/local/bin/gpgconf'];
const worktreeBootstrapState = new Map();
const remoteExistenceCache = new Map();
const REMOTE_EXISTENCE_CACHE_TTL_MS = 30_000;
const GIT_OUTPUT_MAX_BYTES = 20 * 1024 * 1024;
const IMAGE_MAX_BYTES = 50 * 1024 * 1024;
const GIT_NULL_REF = '0'.repeat(40);
const NOT_A_REPOSITORY = 'fatal: not a git repository (or any of the parent directories): .git';
const WORKTREE_INDEX_LOCK_RETRY_DELAY_MS = 250;
const WORKTREE_INDEX_LOCK_STALE_DELAY_MS = 750;

const trimmed = (value) => String(value || '').trim();
const unique = (values) => Array.from(new Set(values));
const linesOf = (text) => String(text || '').split('\n').map((line) => line.trim()).filter(Boolean);
const trimmedList = (values) => values.map(trimmed).filter(Boolean);
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/** Runs the tasks of one key after each other. */
const createKeyedQueue = () => {
  const tails = new Map();
  return {
    async run(key, task) {
      const current = (tails.get(key) ?? Promise.resolve()).then(task);
      const tail = current.catch(() => undefined);
      tails.set(key, tail);
      try {
        return await current;
      } finally {
        if (tails.get(key) === tail) tails.delete(key);
      }
    },
    async idle(key) {
      while (tails.has(key)) await tails.get(key);
    },
  };
};

const indexMutations = createKeyedQueue();
const branchCheckouts = createKeyedQueue();
const worktreeBootstraps = createKeyedQueue();

const normalizeDirectoryPath = (value) => {
  if (typeof value !== 'string') return value;
  const directory = value.trim();
  if (directory === '~') return os.homedir();
  if (directory.startsWith('~/') || directory.startsWith('~\\')) {
    return path.join(os.homedir(), directory.slice(2));
  }
  return directory;
};

const requireGitDirectory = (value) => {
  const directory = normalizeDirectoryPath(value);
  if (typeof directory !== 'string' || !directory) throw new Error('Git directory is required');
  return directory;
};

const bootstrapStateKey = (directory) => {
  const normalized = normalizeDirectoryPath(directory);
  return normalized ? path.resolve(normalized) : '';
};

const createWorktreeBootstrapState = (status, phase, error = null) => ({
  status,
  phase,
  error: trimmed(error) || null,
  updatedAt: Date.now(),
});

const setWorktreeBootstrapState = (directory, status, phase, error) => {
  const state = createWorktreeBootstrapState(status, phase, error);
  worktreeBootstrapState.set(bootstrapStateKey(directory), state);
  return state;
};

const isExecutableFile = (candidate) => {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (process.platform === 'win32') {
      return ['', '.exe', '.cmd', '.bat', '.com'].includes(path.extname(candidate).toLowerCase());
    }
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

// A `git.cmd` shim needs a shell to run; the `git.exe` beside it does not.
const preferGitExe = (candidate) => {
  const exe = candidate.replace(/\.(cmd|bat|com)$/i, '.exe');
  return exe !== candidate && isExecutableFile(exe) ? exe : candidate;
};

const findExecutables = (candidates) => trimmedList(candidates).map(preferGitExe).filter(isExecutableFile);

const windowsGitInstallCandidates = () => (
  trimmedList([process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LocalAppData]).flatMap((root) => [
    path.join(root, 'Git', 'cmd', 'git.exe'),
    path.join(root, 'Git', 'bin', 'git.exe'),
    path.join(root, 'Git', 'mingw64', 'bin', 'git.exe'),
    path.join(root, 'Programs', 'Git', 'cmd', 'git.exe'),
    path.join(root, 'Programs', 'Git', 'bin', 'git.exe'),
  ])
);

const findWindowsGit = () => {
  const [explicit] = findExecutables([process.env.GIT_BINARY, process.env.PICHAMBER_GIT_BINARY]);
  if (explicit) return explicit;

  const pathFolders = trimmedList((process.env.PATH || '').split(path.delimiter));
  const onPath = pathFolders.flatMap((folder) => [path.join(folder, 'git.exe'), path.join(folder, 'git')]);
  if (findExecutables(onPath).length > 0) return 'git';

  const installed = findExecutables(windowsGitInstallCandidates());
  const executables = installed.filter((candidate) => candidate.toLowerCase().endsWith('.exe'));
  // simple-git takes a path with only these characters without complaint.
  return executables.find((candidate) => /^([a-z]:)?([a-z0-9/.\\_~-]+)$/i.test(candidate))
    ?? executables[0]
    ?? installed[0]
    ?? 'git.exe';
};

let resolvedGitBinary = null;
const resolveGitBinary = () => {
  if (process.platform !== 'win32') return 'git';
  resolvedGitBinary ??= findWindowsGit();
  return resolvedGitBinary;
};

const isSocketPath = async (candidate) => (
  Boolean(candidate) && fsp.stat(candidate).then((stat) => stat.isSocket(), () => false)
);

const runGpgconf = async (args) => {
  for (const candidate of gpgconfCandidates) {
    try {
      const { stdout } = await execFileAsync(candidate, args);
      return trimmed(stdout);
    } catch {
      continue;
    }
  }
  return '';
};

const resolveSshAuthSock = async () => {
  if (process.platform === 'win32') return null;

  const gpgSock = path.join(os.homedir(), '.gnupg', 'S.gpg-agent.ssh');
  if (await isSocketPath(gpgSock)) return gpgSock;

  const candidate = await runGpgconf(['--list-dirs', 'agent-ssh-socket']);
  if (!candidate) return null;
  if (await isSocketPath(candidate)) return candidate;

  await runGpgconf(['--launch', 'gpg-agent']);
  const retried = await runGpgconf(['--list-dirs', 'agent-ssh-socket']);
  return await isSocketPath(retried) ? retried : null;
};

// Every git operation builds its env, and without SSH_AUTH_SOCK the lookup
// spawns gpgconf up to three times. Spawning blocks the server event loop for
// the fork, so memoize the result briefly (re-checking that a cached socket
// still exists) and share one in-flight lookup across concurrent git calls.
// A negative result expires too, so an agent started later is picked up.
const SSH_AUTH_SOCK_CACHE_TTL_MS = 60_000;
let sshAuthSockCache = null;
let sshAuthSockInFlight = null;

const resolveSshAuthSockCached = async () => {
  if (sshAuthSockCache && sshAuthSockCache.expiresAt > Date.now()) {
    const cached = sshAuthSockCache.value;
    if (!cached || await isSocketPath(cached)) return cached;
  }
  sshAuthSockInFlight ??= resolveSshAuthSock()
    .then((value) => {
      sshAuthSockCache = { value, expiresAt: Date.now() + SSH_AUTH_SOCK_CACHE_TTL_MS };
      return value;
    })
    .finally(() => {
      sshAuthSockInFlight = null;
    });
  return sshAuthSockInFlight;
};

const buildGitEnv = async () => {
  const env = { ...process.env };
  if (!trimmed(env.SSH_AUTH_SOCK)) {
    const resolved = await resolveSshAuthSockCached();
    if (resolved) env.SSH_AUTH_SOCK = resolved;
  }
  return env;
};

const createGit = (directory) => {
  // Always pin simple-git to an explicit working directory. Omitting baseDir
  // makes simple-git use process.cwd(), which breaks when the PiChamber
  // server was launched from a neutral directory (e.g. $HOME) and the opened
  // project lives elsewhere — session/project discovery then sees spurious
  // "not a git repository" errors and can abort enumeration.
  const baseDir = requireGitDirectory(directory);
  const binary = resolveGitBinary();
  const options = { baseDir, binary };
  if (binary === 'git' || binary === 'git.exe') return simpleGit(options);

  // The path came from this machine's own install, so simple-git's warning about it says nothing new.
  const originalWarn = console.warn;
  console.warn = (...args) => {
    const isBinaryWarning = String(args[0] || '')
      .includes('Invalid value supplied for custom binary, restricted characters must be removed');
    if (!isBinaryWarning) originalWarn(...args);
  };
  try {
    return simpleGit({ ...options, unsafe: { allowUnsafeCustomBinary: true } });
  } finally {
    console.warn = originalWarn;
  }
};

/** Git's trimmed output, or `''` when the command fails: for questions whose answer may be missing. */
const rawOrEmpty = (git, args) => git.raw(args).then(trimmed, () => '');

/** simple-git reports a failure only when Git also wrote to stderr, so never ask this with `--quiet`. */
const succeeds = (git, args) => git.raw(args).then(() => true, () => false);

const resolveGitRepositoryRoot = async (directoryPath, git) => (
  path.resolve(directoryPath, trimmed(await git.raw(['rev-parse', '--show-toplevel'])))
);

const createRepositoryGitContext = async (directory) => {
  const directoryPath = requireGitDirectory(directory);
  const directoryGit = createGit(directoryPath);
  const repoRoot = await resolveGitRepositoryRoot(directoryPath, directoryGit);
  const git = path.resolve(directoryPath) === repoRoot ? directoryGit : createGit(repoRoot);
  return { directoryPath, directoryGit, repoRoot, git };
};

const withGitIndexMutationQueue = async (directory, task) => {
  const directoryPath = requireGitDirectory(directory);
  // Without a repository root, the directory itself still keeps its own changes in order.
  const key = await createRepositoryGitContext(directoryPath).then(({ repoRoot }) => repoRoot, () => path.resolve(directoryPath));
  return indexMutations.run(key, task);
};

const validateRepositoryFilePaths = (directoryPath, filePaths) => {
  const repoRoot = path.resolve(directoryPath);
  for (const filePath of filePaths) {
    const absoluteTarget = path.resolve(repoRoot, filePath);
    if (!absoluteTarget.startsWith(repoRoot + path.sep) && absoluteTarget !== repoRoot) {
      throw new Error(`Path is outside repository: ${filePath}`);
    }
  }
};

const toGitPath = (value) => value.replace(/\\/g, '/');

const isInsideOrSameDirectory = (root, target) => {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

/** A file named from the repository root or from the opened folder, whichever Git or the disk knows. */
const resolveGitFileContext = async ({ directoryPath, directoryGit, repoRoot }, filePath) => {
  const candidates = unique([path.resolve(repoRoot, filePath), path.resolve(directoryPath, filePath)]);

  for (const absolutePath of candidates) {
    if (!isInsideOrSameDirectory(repoRoot, absolutePath)) continue;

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

const resolveRepoPaths = async (context, filePaths) => unique(await Promise.all(
  filePaths.map(async (filePath) => (await resolveGitFileContext(context, filePath)).repoPath)
));

const cleanBranchName = (branch) => (branch ? branch.replace(/^(?:refs\/heads\/|heads\/|refs\/)/, '') : branch);

const PICHAMBER_ADJECTIVES = [
  'brave', 'calm', 'clever', 'cosmic', 'crisp', 'curious', 'eager', 'gentle', 'glowing', 'happy',
  'hidden', 'jolly', 'kind', 'lucky', 'mighty', 'misty', 'neon', 'nimble', 'playful', 'proud',
  'quick', 'quiet', 'shiny', 'silent', 'stellar', 'sunny', 'swift', 'tidy', 'witty',
];

const PICHAMBER_NOUNS = [
  'cabin', 'cactus', 'canyon', 'circuit', 'comet', 'eagle', 'engine', 'falcon', 'forest', 'garden', 'harbor',
  'island', 'knight', 'lagoon', 'meadow', 'moon', 'mountain', 'nebula', 'orchid', 'otter', 'panda',
  'pixel', 'planet', 'river', 'rocket', 'sailor', 'squid', 'star', 'tiger', 'wizard', 'wolf',
];

const PICHAMBER_WORKTREE_ATTEMPTS = 26;

const pickRandom = (values) => values[Math.floor(Math.random() * values.length)];

const generatePiChamberRandomName = () => `${pickRandom(PICHAMBER_ADJECTIVES)}-${pickRandom(PICHAMBER_NOUNS)}`;

const slugWorktreeName = (value) => trimmed(value)
  .replace(/^(?:refs\/)?heads\//, '')
  .replace(/^\/+|\/+$/g, '')
  .replace(/[^A-Za-z0-9._-]+/g, '-')
  .replace(/-+/g, '-')
  .replace(/^-|-$/g, '')
  .slice(0, 80);

/** The entries of `git worktree list --porcelain`: a block of `key value` lines each. */
const parseWorktreePorcelain = (raw) => raw.split(/\r?\n\r?\n/).flatMap((block) => {
  const fields = new Map(linesOf(block).map((line) => {
    const [key] = line.split(' ', 1);
    return [key, line.slice(key.length + 1)];
  }));
  if (!fields.get('worktree')) return [];
  return [{
    worktree: fields.get('worktree'),
    head: fields.get('HEAD'),
    branch: cleanBranchName(fields.get('branch')),
    detached: fields.has('detached'),
    locked: fields.has('locked'),
    prunable: fields.has('prunable'),
  }];
});

const canonicalPath = async (input) => {
  const absolutePath = path.resolve(input);
  const realPath = await fsp.realpath(absolutePath).catch(() => absolutePath);
  const normalized = path.normalize(realPath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

const checkPathExists = (targetPath) => fsp.stat(targetPath).then(() => true, () => false);

const assertCommitHash = (hash) => {
  if (typeof hash !== 'string' || !/^[0-9a-fA-F]{7,40}$/.test(hash)) throw new Error('Invalid commit hash');
};

/** `origin/feature/x`, `remotes/origin/feature/x` or `refs/remotes/origin/feature/x`, taken apart. */
const parseRemoteBranchRef = (value) => {
  const remoteRef = trimmed(value).replace(/^(?:refs\/)?remotes\//, '');
  const slashIndex = remoteRef.indexOf('/');
  if (slashIndex <= 0 || slashIndex === remoteRef.length - 1) return null;
  return {
    remote: remoteRef.slice(0, slashIndex),
    branch: remoteRef.slice(slashIndex + 1),
    remoteRef,
    fullRef: `refs/remotes/${remoteRef}`,
  };
};

const refExists = async (cwd, fullRef) => (
  (await runGitCommand(cwd, ['show-ref', '--verify', '--quiet', fullRef])).success
);

const localBranchExists = (cwd, branch) => refExists(cwd, `refs/heads/${branch}`);

/** The remote branch a name stands for, or null when a local branch has that very name. */
const resolveRemoteBranchRef = async (primaryWorktree, value) => {
  const parsed = parseRemoteBranchRef(value);
  if (!parsed || /^(?:refs\/)?remotes\//.test(value)) return parsed;
  return await localBranchExists(primaryWorktree, value) ? null : parsed;
};

const parseGitErrorText = (error) => {
  // Some runtimes (notably Bun + simple-git GitError) surface the fatal text
  // primarily via message/toString; keep String(error) as a last resort so
  // "not a git repository" matching never misses and aborts callers.
  const fallback = !error?.message && error != null ? String(error) : '';
  return trimmedList([error?.stderr, error?.stdout, error?.message, fallback].filter((part) => typeof part === 'string')).join('\n');
};

const isMissingPathspecError = (error) => {
  const text = parseGitErrorText(error);
  return text.includes('pathspec') && text.includes('did not match any files');
};

const mentions = (error, phrases) => {
  const message = String(error?.message || error || '').toLowerCase();
  return phrases.some((phrase) => message.includes(phrase));
};

/** Runs a Git step that may stop on conflicts, and then answers with the files in conflict instead of failing. */
const orConflicts = async (git, phrases, step) => {
  try {
    await step();
    return { success: true, conflict: false };
  } catch (error) {
    if (!mentions(error, phrases)) throw error;
    const status = await git.status().catch(() => null);
    return { success: false, conflict: true, conflictFiles: status?.conflicted || [] };
  }
};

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

const buildRawGitOptions = (raw) => {
  if (Array.isArray(raw)) return trimmedList(raw);
  if (!raw || typeof raw !== 'object') return [];
  return Object.entries(raw).flatMap(([key, value]) => {
    const option = key.trim();
    if (!option || value === false) return [];
    return value === true || value == null ? [option] : [option, String(value)];
  });
};

const getRemoteBranchComparison = async (git, remote, branch) => {
  const remoteRef = `refs/remotes/${remote}/${branch}`;
  if (!await rawOrEmpty(git, ['rev-parse', '--verify', remoteRef])) return null;
  const counts = parseCounts(await rawOrEmpty(git, ['rev-list', '--left-right', '--count', `HEAD...${remoteRef}`]));
  return counts && { remote, branch, ahead: counts[0], behind: counts[1] };
};

const isNotGitRepositoryError = (error) => /not a git repository/i.test(parseGitErrorText(error));

// A directory that no longer exists (e.g. a worktree deleted while something
// was still polling its status) is an expected, benign condition — not a fault
// to scream about. simple-git throws "Cannot use simple-git on a directory that
// does not exist"; the underlying fs errors are ENOENT/ENOTDIR.
const isMissingDirectoryError = (error) => (
  error?.code === 'ENOENT'
  || error?.code === 'ENOTDIR'
  || /does not exist|no such file or directory/i.test(parseGitErrorText(error))
);

const runGitCommand = async (cwd, args, extraEnv = {}) => {
  try {
    const { stdout, stderr } = await execFileAsync(resolveGitBinary(), args, {
      cwd,
      env: { ...await buildGitEnv(), ...extraEnv },
      windowsHide: true,
      maxBuffer: GIT_OUTPUT_MAX_BYTES,
    });
    return { success: true, exitCode: 0, stdout, stderr };
  } catch (error) {
    return {
      success: false,
      // null when git never exited with a code (spawn failure, output over maxBuffer).
      exitCode: typeof error?.code === 'number' ? error.code : null,
      stdout: String(error?.stdout || ''),
      stderr: String(error?.stderr || ''),
      message: parseGitErrorText(error),
    };
  }
};

const runGitCommandOrThrow = async (cwd, args, fallbackMessage, extraEnv) => {
  const result = await runGitCommand(cwd, args, extraEnv);
  if (!result.success) throw new Error(result.message || fallbackMessage);
  return trimmed(result.stdout);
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

/** The main checkout a `.git` or `.git/worktrees/<name>` folder belongs to. */
const primaryWorktreeRootFromGitDir = (gitDir) => {
  const [, root] = toGitPath(gitDir).match(/^(.+?)\/\.git(?:\/worktrees\/.*)?$/) ?? [];
  return root;
};

const resolvePrimaryWorktreeRoot = async (directory) => {
  const result = await runGitCommand(directory, ['rev-parse', '--absolute-git-dir', '--git-common-dir']);
  const [gitDir = '', commonDir = ''] = linesOf(result.success ? result.stdout : '');
  return primaryWorktreeRootFromGitDir(gitDir)
    ?? primaryWorktreeRootFromGitDir(path.resolve(directory, commonDir))
    ?? directory;
};

const PICHAMBER_ID_FILE_MAX_BYTES = 256;

// Sandboxed code can write `.git`, so the id file is never followed through a
// symlink: it is read only as a small regular file, and replaced by renaming a
// new file over it (rename swaps a symlink itself, it does not follow it).
const readPiChamberIdFile = async (idFile) => {
  const info = await fsp.lstat(idFile).catch(() => null);
  if (!info?.isFile() || info.size > PICHAMBER_ID_FILE_MAX_BYTES) return '';
  const handle = await fsp.open(idFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)).catch(() => null);
  if (!handle) return '';
  try {
    const buffer = Buffer.alloc(PICHAMBER_ID_FILE_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return bytesRead > PICHAMBER_ID_FILE_MAX_BYTES ? '' : buffer.toString('utf8', 0, bytesRead).trim();
  } catch {
    return '';
  } finally {
    await handle.close().catch(() => undefined);
  }
};

const writePiChamberIdFile = async (idFile, projectId) => {
  const info = await fsp.lstat(idFile).catch((error) => (error?.code === 'ENOENT' ? null : undefined));
  // A symlink is replaced itself by the rename below; anything else that is
  // not a regular file (a directory, a device) is left alone.
  if (info === undefined || (info && !info.isFile() && !info.isSymbolicLink())) return;
  const temp = `${idFile}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(temp, projectId, { encoding: 'utf8', flag: 'wx', mode: 0o644 });
    await fsp.rename(temp, idFile);
  } catch {
    await fsp.rm(temp, { force: true }).catch(() => undefined);
  }
};

// The id a sandboxed project was first seen with. Its sandbox owns and is
// granted `worktree/<that id>` only, and the sandboxed agent can rewrite the
// id file, so a remembered id stands whatever the file says: a worktree
// created under another id would be outside the sandbox, or inside another
// project's. An unreadable record throws rather than trust the file.
const rememberedPiChamberProjectIds = async (primaryWorktree) => {
  const ids = await createWorktreeIdStore({ file: resolvePiChamberDataPath(['pi', 'sandbox', 'worktree-ids.json']) }).read();
  const root = path.resolve(primaryWorktree);
  const real = await fsp.realpath(root).catch(() => root);
  return {
    own: ids.get(root) ?? ids.get(real) ?? null,
    // Ids remembered for other projects: their sandboxes are granted those
    // folders, so this project's worktrees must not be filed there.
    others: new Set([...ids].filter(([other]) => other !== root && other !== real).map(([, id]) => id)),
  };
};

// The worktree folder id of a project nothing is remembered for. A clone of
// a repository whose folder a sandboxed project holds gets its own instead.
const unsharedPiChamberProjectId = (primaryWorktree, id, others) => (
  others.has(id) ? ownWorktreeId(primaryWorktree) : id
);

const ensurePiChamberProjectId = async (primaryWorktree) => {
  const { own: remembered, others } = await rememberedPiChamberProjectIds(primaryWorktree);
  if (remembered) return remembered;
  const gitDir = path.join(primaryWorktree, '.git');
  const idFile = path.join(gitDir, 'pichamber');
  const existing = await readPiChamberIdFile(idFile);
  // The id names a folder under the data directory, and an agent working in
  // the repository can write this file: only a commit hash is taken from it.
  // Anything else is replaced by the id derived below.
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(existing)) {
    return unsharedPiChamberProjectId(primaryWorktree, existing, others);
  }

  const roots = await runGitCommandOrThrow(
    primaryWorktree,
    ['rev-list', '--max-parents=0', '--all'],
    'Failed to resolve repository roots'
  );
  const [projectId] = linesOf(roots).sort();
  if (!projectId) {
    throw new Error('Failed to derive PiChamber project ID');
  }

  await fsp.mkdir(gitDir, { recursive: true }).catch(() => undefined);
  await writePiChamberIdFile(idFile, projectId);

  return unsharedPiChamberProjectId(primaryWorktree, projectId, others);
};

const resolveWorktreeProjectContext = async (directory) => {
  const directoryPath = requireGitDirectory(directory);
  const topLevel = path.resolve(directoryPath, await runGitCommandOrThrow(
    directoryPath,
    ['rev-parse', '--show-toplevel'],
    'Failed to resolve git top-level directory'
  ));
  const commonDir = path.resolve(topLevel, await runGitCommandOrThrow(
    topLevel,
    ['rev-parse', '--git-common-dir'],
    'Failed to resolve git common directory'
  ));
  const primaryWorktree = path.dirname(commonDir);
  const projectID = await ensurePiChamberProjectId(primaryWorktree);
  return { primaryWorktree, worktreeRoot: resolvePiChamberDataPath(['worktree', projectID]) };
};

const listWorktreeEntries = async (directory) => parseWorktreePorcelain(
  await runGitCommandOrThrow(directory, ['worktree', 'list', '--porcelain'], 'Failed to list git worktrees')
);

const resolveCandidateDirectory = async ({ worktreeRoot, primaryWorktree }, preferredName, explicitBranchName) => {
  const baseName = slugWorktreeName(preferredName);

  for (let attempt = 0; attempt < PICHAMBER_WORKTREE_ATTEMPTS; attempt += 1) {
    const name = [baseName, baseName && attempt === 0 ? '' : generatePiChamberRandomName()].filter(Boolean).join('-');
    const directory = path.join(worktreeRoot, name);
    if (await checkPathExists(directory)) continue;

    if (explicitBranchName) return { name, directory, branch: explicitBranchName };
    const branch = `pichamber/${name}`;
    if (!await localBranchExists(primaryWorktree, branch)) return { name, directory, branch };
  }

  throw new Error('Failed to generate a unique worktree name');
};

const resolveBranchForExistingMode = async (primaryWorktree, existingBranch, preferredBranchName) => {
  if (!existingBranch) {
    throw new Error('existingBranch is required in existing mode');
  }

  const localBranch = cleanBranchName(existingBranch);
  if (await localBranchExists(primaryWorktree, localBranch)) {
    return { localBranch, checkoutRef: localBranch, remoteRef: null };
  }

  const remoteRef = parseRemoteBranchRef(existingBranch);
  if (!remoteRef) {
    throw new Error(`Branch not found: ${existingBranch}`);
  }

  if (!await refExists(primaryWorktree, remoteRef.fullRef)) {
    await fetchRemoteBranchRef(primaryWorktree, remoteRef).catch(() => undefined);
    if (!await refExists(primaryWorktree, remoteRef.fullRef)) {
      throw new Error(`Remote branch not found: ${existingBranch}`);
    }
  }

  return {
    localBranch: cleanBranchName(preferredBranchName || remoteRef.branch),
    checkoutRef: remoteRef.remoteRef,
    remoteRef,
  };
};

const branchInUseMessage = async (primaryWorktree, localBranch) => {
  const inUse = (await listWorktreeEntries(primaryWorktree)).find((entry) => entry.branch === localBranch);
  return inUse ? `Branch is already checked out in ${inUse.worktree}` : null;
};

const cleanupFailedFastWorktreeCreate = async (context, candidate) => {
  const candidateDirectory = path.resolve(candidate.directory);
  const worktreeRoot = path.resolve(context.worktreeRoot);
  if (candidateDirectory === worktreeRoot || !isInsideOrSameDirectory(worktreeRoot, candidateDirectory)) return;

  const attached = await runGitCommand(candidateDirectory, ['rev-parse', '--is-inside-work-tree']);
  if (trimmed(attached.stdout) === 'true') return;

  // rmdir removes only an empty folder, so files somebody already put there stay.
  await fsp.rmdir(candidateDirectory).catch((error) => {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error?.code)) {
      console.warn('Failed to clean up empty worktree directory after creation failure:', messageOf(error));
    }
  });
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

const queueWorktreeBootstrap = ({ directory, primaryWorktree, localBranch, upstream, startCommand }) => {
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

const ensureRemoteWithUrl = async (primaryWorktree, { name, url }) => {
  if (!name || !url) return;
  const current = await runGitCommand(primaryWorktree, ['remote', 'get-url', name]);
  if (!current.success) {
    await runGitCommandOrThrow(primaryWorktree, ['remote', 'add', name, url], 'Failed to add git remote');
  } else if (trimmed(current.stdout) !== url) {
    await runGitCommandOrThrow(primaryWorktree, ['remote', 'set-url', name, url], 'Failed to update git remote URL');
  }
};

const fetchRemoteBranchRef = (primaryWorktree, { remote, branch }) => runGitCommandOrThrow(
  primaryWorktree,
  ['fetch', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`],
  `Failed to fetch ${remote}/${branch}`
);

/** Why a remote does not offer a branch, or null when it does. `url` asks an address that is no remote here yet. */
const findRemoteBranchProblem = async (primaryWorktree, { remote, branch, remoteRef }, url) => {
  const answer = await runGitCommand(primaryWorktree, ['ls-remote', '--heads', url || remote, `refs/heads/${branch}`]);
  if (!answer.success) return { code: 'remote_unreachable', message: `Unable to query remote ${remote}` };
  if (!trimmed(answer.stdout)) return { code: 'start_ref_not_found', message: `Remote branch not found: ${remoteRef}` };
  return null;
};

const setUpstream = async (cwd, localBranch, { remote, branch }) => {
  const linked = await runGitCommand(cwd, ['branch', `--set-upstream-to=${remote}/${branch}`, localBranch]);
  if (linked.success) return;
  // Git links only a remote branch it has fetched; the settings alone work as soon as it has.
  for (const [key, value] of [['remote', remote], ['merge', `refs/heads/${branch}`]]) {
    const setting = `branch.${localBranch}.${key}`;
    await runGitCommandOrThrow(cwd, ['config', setting, value], `Failed to set ${setting}`);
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
const parseNumstat = (raw) => linesOf(raw).flatMap((line) => {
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

const readDiffStats = async ({ git, repoRoot }, files) => {
  const stats = new Map();
  const [staged, working] = await Promise.all([
    git.raw(['diff', '--cached', '--numstat']).catch(() => ''),
    git.raw(['diff', '--numstat']).catch(() => ''),
  ]);
  for (const entry of [...parseNumstat(staged), ...parseNumstat(working)]) {
    const total = stats.get(entry.path) ?? { insertions: 0, deletions: 0 };
    stats.set(entry.path, {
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

const readGitInternalFile = async ({ repoRoot, git }, gitPath) => {
  const internalPath = await rawOrEmpty(git, ['rev-parse', '--git-path', gitPath]);
  return internalPath ? fsp.readFile(path.resolve(repoRoot, internalPath), 'utf8').catch(() => '') : '';
};

/** The merge under way: the commit being merged in and the prepared message. */
const readMerge = async (context) => {
  const head = await rawOrEmpty(context.git, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
  return head ? { head, message: await readGitInternalFile(context, 'MERGE_MSG') } : null;
};

const readRebase = async (context) => {
  for (const folder of ['rebase-merge', 'rebase-apply']) {
    const headName = trimmed(await readGitInternalFile(context, `${folder}/head-name`)).replace('refs/heads/', '');
    const onto = trimmed(await readGitInternalFile(context, `${folder}/onto`)).slice(0, 7);
    if (headName || onto) return { headName, onto };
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

const DIFF_SOURCES = new Set(['unstaged', 'staged', 'head']);

const EMPTY_TREE_BY_OBJECT_FORMAT = {
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
};

export function resolveDiffSource({ source, staged = false } = {}) {
  if (source === undefined || source === null || source === '') {
    return staged ? 'staged' : 'unstaged';
  }
  if (!DIFF_SOURCES.has(source)) {
    throw new Error(`Invalid diff source: ${source}`);
  }
  return source;
}

const resolveHeadDiffBase = async (git) => {
  if (await rawOrEmpty(git, ['rev-parse', '--verify', '--quiet', 'HEAD'])) return 'HEAD';
  const objectFormat = await rawOrEmpty(git, ['rev-parse', '--show-object-format']);
  return EMPTY_TREE_BY_OBJECT_FORMAT[objectFormat] ?? EMPTY_TREE_BY_OBJECT_FORMAT.sha1;
};

const diffArgs = (contextLines) => [
  'diff',
  '--no-color',
  ...(typeof contextLines === 'number' && !Number.isNaN(contextLines) ? [`-U${Math.max(0, contextLines)}`] : []),
];

export async function getDiff(directory, { path: filePath, staged = false, source, contextLines = 3 } = {}) {
  const diffSource = resolveDiffSource({ source, staged });
  const context = await createRepositoryGitContext(directory);
  const { git, repoRoot } = context;
  const file = filePath ? await resolveGitFileContext(context, filePath) : null;

  const diff = await git.raw([
    ...diffArgs(contextLines),
    ...(diffSource === 'staged' ? ['--cached'] : []),
    ...(diffSource === 'head' ? [await resolveHeadDiffBase(git)] : []),
    ...(file ? ['--', file.repoPath] : []),
  ]);
  if (diff.trim() || diffSource === 'staged' || !file) return diff;
  if (await succeeds(git, ['ls-files', '--error-unmatch', '--', file.repoPath])) return diff;

  if (file.isSymbolicLink) {
    return [
      `diff --git a/${file.repoPath} b/${file.repoPath}`,
      'new file mode 120000',
      '--- /dev/null',
      `+++ b/${file.repoPath}`,
      '@@ -0,0 +1 @@',
      `+${await fsp.readlink(file.absolutePath)}`,
      '\\ No newline at end of file',
      '',
    ].join('\n');
  }

  // Not simple-git: it rejects any non-zero exit that wrote to stderr (such
  // as a CRLF warning) and drops the exit code. `--no-index` exits 1 when
  // the files differ, which is always the case here, so read the exit code
  // and stdout directly. Anything above 1 is a real failure.
  const noIndex = await runGitCommand(repoRoot, [...diffArgs(contextLines), '--no-index', '--', '/dev/null', file.repoPath]);
  if (noIndex.exitCode === 0 || noIndex.exitCode === 1) return noIndex.stdout;
  throw new Error(noIndex.message || 'git diff --no-index failed');
}

const resolveRangeDiffBase = async (git, base) => {
  // Prefer remote-tracking base ref so merged commits don't reappear
  // when local base branch is stale (common when user stays on feature branch).
  if (await rawOrEmpty(git, ['rev-parse', '--verify', `refs/remotes/origin/${base}`])) return `origin/${base}`;

  // Not every repository has an `origin`. When the base names a branch that
  // exists only on another remote, a bare name does not resolve — git looks in
  // refs/heads, not across remotes — and the diff fails with "ambiguous
  // argument". Fall back to whichever remote actually carries it.
  if (/[*?[\]^~:\\]/.test(base) || await rawOrEmpty(git, ['rev-parse', '--verify', `refs/heads/${base}`])) return base;
  return await rawOrEmpty(git, ['for-each-ref', '--count=1', '--format=%(refname:short)', `refs/remotes/*/${base}`]) || base;
};

export async function getRangeDiff(directory, { base, head, path: filePath, contextLines = 3 } = {}) {
  const context = await createRepositoryGitContext(directory);
  const baseRef = trimmed(base);
  const headRef = trimmed(head);
  if (!baseRef || !headRef) {
    throw new Error('base and head are required');
  }

  return context.git.raw([
    ...diffArgs(contextLines),
    `${await resolveRangeDiffBase(context.git, baseRef)}...${headRef}`,
    ...(filePath ? ['--', (await resolveGitFileContext(context, filePath)).repoPath] : []),
  ]);
}

const IMAGE_MIME_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  avif: 'image/avif',
};

const BINARY_SNIFF_BYTES = 8192;

const looksBinaryBySniff = async (absolutePath) => {
  const handle = await fsp.open(absolutePath, 'r').catch(() => null);
  if (!handle) return false;
  try {
    const buffer = Buffer.alloc(BINARY_SNIFF_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, BINARY_SNIFF_BYTES, 0);
    return buffer.subarray(0, bytesRead).includes(0);
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => undefined);
  }
};

const isBinaryDiff = async (repoRoot, repoPath, staged) => {
  const numstat = async (...args) => {
    const [entry] = parseNumstat((await runGitCommand(repoRoot, ['diff', '--numstat', ...args])).stdout);
    return entry;
  };
  const entry = staged
    ? await numstat('--cached', '--', repoPath)
    // An untracked file has no entry of its own, so it is compared with nothing.
    : await numstat('--', repoPath) ?? await numstat('--no-index', '--', '/dev/null', repoPath);
  return entry?.isBinary ?? false;
};

export async function getFileDiff(directory, { path: filePath, staged = false } = {}) {
  if (!directory || !filePath) {
    throw new Error('directory and path are required for getFileDiff');
  }

  const context = await createRepositoryGitContext(directory);
  const { repoRoot, git } = context;
  const { absolutePath, repoPath, isSymbolicLink } = await resolveGitFileContext(context, filePath);
  const mimeType = IMAGE_MIME_TYPES[filePath.split('.').pop()?.toLowerCase()];

  if (!mimeType && !isSymbolicLink) {
    if (await looksBinaryBySniff(absolutePath) || await isBinaryDiff(repoRoot, repoPath, staged)) {
      return { original: '', modified: '', path: filePath, isBinary: true };
    }
  }

  const toText = (content) => {
    if (!mimeType) return content.toString('utf8').replace(/\r\n/g, '\n');
    return content.length ? `data:${mimeType};base64,${content.toString('base64')}` : '';
  };
  const readCommitted = async (revision) => {
    const args = ['show', `${revision}:${repoPath}`];
    if (!mimeType) return toText(await git.show(args.slice(1)));
    const { stdout } = await execFileAsync(resolveGitBinary(), args, {
      cwd: repoRoot,
      encoding: 'buffer',
      windowsHide: true,
      maxBuffer: IMAGE_MAX_BYTES,
    });
    return toText(stdout);
  };
  const readWorkingFile = async () => {
    try {
      if (isSymbolicLink) return await fsp.readlink(absolutePath);
      return (await fsp.stat(absolutePath)).isFile() ? toText(await fsp.readFile(absolutePath)) : '';
    } catch (error) {
      if (error?.code === 'ENOENT') return '';
      throw error;
    }
  };

  return {
    original: await readCommitted('HEAD').catch(() => ''),
    modified: await (staged ? readCommitted('') : readWorkingFile()),
    path: filePath,
    isBinary: false,
  };
}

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

export async function pull(directory, options = {}) {
  const { git } = await createRepositoryGitContext(directory);
  const requested = options.options || {};
  const pullOptions = options.rebase === true
    ? { ...(typeof requested === 'object' && !Array.isArray(requested) ? requested : {}), '--rebase': null }
    : requested;
  const remote = trimmed(options.remote);
  // simple-git only includes the remote when both remote and branch are provided.
  // Resolve the current branch so selecting a remote in the UI really runs `git pull <remote> <branch>`.
  const branch = trimmed(options.branch) || (remote && trimmed((await git.status()).current));

  const { summary, files, insertions, deletions } = await git.pull(remote || 'origin', branch || undefined, pullOptions);
  return { success: true, summary, files, insertions, deletions };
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

const withSetUpstream = (options) => {
  if (options && typeof options === 'object' && !Array.isArray(options)) return { ...options, '--set-upstream': null };
  return unique([...(Array.isArray(options) ? options : []), '--set-upstream']);
};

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
  const publish = (remoteName, branchName) => pushTo(remoteName, branchName, withSetUpstream(options.options));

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
    return await pushTo(remote || 'origin', branch, options.options || {});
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
  await git.raw(['fetch', ...buildRawGitOptions(options.options), trimmed(options.remote) || 'origin', ...trimmedList([options.branch])]);
  return { success: true };
}

const requireFilePaths = (directory, paths, operation) => {
  const filePaths = unique(trimmedList(Array.isArray(paths) ? paths : [paths]));
  if (!directory || filePaths.length === 0) {
    throw new Error(`directory and path are required for ${operation}`);
  }
  validateRepositoryFilePaths(normalizeDirectoryPath(directory), filePaths);
  return filePaths;
};

export async function stageFiles(directory, paths) {
  const filePaths = requireFilePaths(directory, paths, 'stageFile');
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
  const filePaths = requireFilePaths(directory, paths, 'unstageFile');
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
    const requestedFiles = trimmedList(Array.isArray(options.files) ? options.files : []);
    // Callers that name the files to stage commit the index as it then is, not whole files.
    const filesToStage = Array.isArray(options.stageFiles) ? trimmedList(options.stageFiles) : null;
    let committedPaths;
    let temporarilyUnstaged = [];

    try {
      if (options.addAll) {
        await git.add('.');
      } else if (requestedFiles.length > 0) {
        const status = await git.status();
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

export async function getWorktrees(directory) {
  const directoryPath = normalizeDirectoryPath(directory);
  if (!directoryPath || !fs.existsSync(directoryPath)) {
    throw new Error('Git worktree directory does not exist');
  }

  const primaryCanonical = await canonicalPath(await resolvePrimaryWorktreeRoot(directoryPath));
  return Promise.all((await listWorktreeEntries(directoryPath)).map(async (entry) => ({
    head: entry.head || '',
    name: path.basename(entry.worktree),
    branch: entry.branch || null,
    path: entry.worktree,
    isPrimary: await canonicalPath(entry.worktree) === primaryCanonical,
    detached: entry.detached || !entry.branch,
    locked: entry.locked,
    prunable: entry.prunable,
  })));
}

const readWorktreeInput = (input) => {
  const ensureRemote = { name: trimmed(input?.ensureRemoteName), url: trimmed(input?.ensureRemoteUrl) };
  return {
    mode: input?.mode === 'existing' ? 'existing' : 'new',
    worktreeName: input?.worktreeName || input?.name,
    branchName: cleanBranchName(trimmed(input?.branchName)),
    existingBranch: trimmed(input?.existingBranch),
    startRef: trimmed(input?.startRef) || 'HEAD',
    ensureRemote,
    // Whether the caller brings the address of this remote, which may not be set up here yet.
    bringsRemote: (remoteRef) => Boolean(remoteRef && ensureRemote.url && ensureRemote.name === remoteRef.remote),
    // The branch to follow, `null` when none is wanted. Without a remote or a branch it is incomplete.
    upstreamOf: (remoteRef) => (input?.setUpstream ? {
      remote: trimmed(input.upstreamRemote || remoteRef?.remote),
      branch: trimmed(input.upstreamBranch || remoteRef?.branch),
    } : null),
    startCommand: input?.startCommand,
    returnAfterDirectoryCreated: input?.returnAfterDirectoryCreated === true,
  };
};

const resolveExistingBranchForValidation = async (primaryWorktree, request) => {
  const remoteRef = await resolveRemoteBranchRef(primaryWorktree, request.existingBranch);
  if (!request.bringsRemote(remoteRef)) {
    return resolveBranchForExistingMode(primaryWorktree, request.existingBranch, request.branchName);
  }
  const problem = await findRemoteBranchProblem(primaryWorktree, remoteRef, request.ensureRemote.url);
  if (problem) throw new Error(problem.message);
  return { localBranch: cleanBranchName(request.branchName || remoteRef.branch), remoteRef };
};

const findStartRefProblem = async (primaryWorktree, request, remoteRef) => {
  if (remoteRef) {
    return findRemoteBranchProblem(primaryWorktree, remoteRef, request.bringsRemote(remoteRef) ? request.ensureRemote.url : '');
  }
  if (request.startRef === 'HEAD') return null;
  const startRef = await runGitCommand(primaryWorktree, ['rev-parse', '--verify', '--quiet', request.startRef]);
  return startRef.success ? null : { code: 'start_ref_not_found', message: `Start ref not found: ${request.startRef}` };
};

export async function validateWorktreeCreate(directory, input = {}) {
  const request = readWorktreeInput(input);
  const { mode, branchName, ensureRemote } = request;
  const errors = [];
  const fail = (code, message) => errors.push({ code, message });

  try {
    const { primaryWorktree } = await resolveWorktreeProjectContext(directory);
    let localBranch = '';
    let remoteRef = null;

    if (mode === 'existing') {
      try {
        ({ localBranch, remoteRef } = await resolveExistingBranchForValidation(primaryWorktree, request));
      } catch (error) {
        fail('branch_not_found', messageOf(error));
      }
    } else {
      localBranch = branchName;
      if (branchName && await localBranchExists(primaryWorktree, branchName)) {
        fail('branch_exists', `Branch already exists: ${branchName}`);
      }
      remoteRef = await resolveRemoteBranchRef(primaryWorktree, request.startRef);
      const problem = await findStartRefProblem(primaryWorktree, request, remoteRef);
      if (problem) errors.push(problem);
    }

    const inUse = localBranch && await branchInUseMessage(primaryWorktree, localBranch);
    if (inUse) fail('branch_in_use', inUse);

    if (Boolean(ensureRemote.name) !== Boolean(ensureRemote.url)) {
      fail('invalid_remote_config', 'Both ensureRemoteName and ensureRemoteUrl are required together');
    }

    const upstream = request.upstreamOf(remoteRef);
    if (upstream && !(upstream.remote && upstream.branch)) {
      fail('upstream_incomplete', 'upstreamRemote and upstreamBranch are required when setUpstream is true');
    } else if (upstream && upstream.remote !== ensureRemote.name) {
      const remote = await runGitCommand(primaryWorktree, ['remote', 'get-url', upstream.remote]);
      if (!remote.success) fail('remote_not_found', `Remote not found: ${upstream.remote}`);
    }

    return { ok: errors.length === 0, errors, resolved: { mode, localBranch: localBranch || null } };
  } catch (error) {
    return { ok: false, errors: [{ code: 'validation_failed', message: messageOf(error) }] };
  }
}

/** What `git worktree add` needs for the request: its arguments, the new branch and the remote branch it comes from. */
const prepareWorktreeBranch = async (primaryWorktree, candidate, request) => {
  if (request.mode === 'existing') {
    const requestedRemoteRef = await resolveRemoteBranchRef(primaryWorktree, request.existingBranch);
    if (request.bringsRemote(requestedRemoteRef)) {
      await ensureRemoteWithUrl(primaryWorktree, request.ensureRemote);
      await fetchRemoteBranchRef(primaryWorktree, requestedRemoteRef);
    }
    const { localBranch, checkoutRef, remoteRef } = await resolveBranchForExistingMode(
      primaryWorktree,
      request.existingBranch,
      request.branchName
    );
    return { localBranch, remoteRef, args: [...(remoteRef ? ['-b', localBranch] : []), candidate.directory, checkoutRef] };
  }

  const localBranch = candidate.branch;
  if (await localBranchExists(primaryWorktree, localBranch)) {
    throw new Error(`Branch already exists: ${localBranch}`);
  }
  return {
    localBranch,
    remoteRef: await resolveRemoteBranchRef(primaryWorktree, request.startRef),
    args: ['-b', localBranch, candidate.directory, ...(request.startRef === 'HEAD' ? [] : [request.startRef])],
  };
};

const startedWorktree = (candidate, branch, head) => ({
  head,
  name: candidate.name,
  branch,
  path: candidate.directory,
  directoryCreated: true,
  bootstrapStatus: setWorktreeBootstrapState(candidate.directory, 'pending', 'directory-created'),
});

async function attachGitWorktreeToCandidate({ primaryWorktree }, candidate, request) {
  const { localBranch, remoteRef, args } = await prepareWorktreeBranch(primaryWorktree, candidate, request);
  const inUse = await branchInUseMessage(primaryWorktree, localBranch);
  if (inUse) throw new Error(inUse);

  await ensureRemoteWithUrl(primaryWorktree, request.ensureRemote);
  if (request.mode === 'new' && remoteRef) await fetchRemoteBranchRef(primaryWorktree, remoteRef);
  await runGitCommandOrThrow(primaryWorktree, ['worktree', 'add', '--no-checkout', ...args], 'Failed to create git worktree');

  const head = await runGitCommand(candidate.directory, ['rev-parse', 'HEAD']);
  const created = startedWorktree(candidate, localBranch, trimmed(head.stdout));
  const upstream = request.upstreamOf(remoteRef);
  queueWorktreeBootstrap({
    directory: candidate.directory,
    primaryWorktree,
    localBranch,
    upstream: upstream?.remote && upstream.branch ? upstream : null,
    startCommand: request.startCommand,
  });
  return created;
}

export async function createWorktree(directory, input = {}) {
  const request = readWorktreeInput(input);
  const context = await resolveWorktreeProjectContext(directory);

  if (request.returnAfterDirectoryCreated) {
    const { ok, errors } = await validateWorktreeCreate(directory, input);
    if (!ok) throw new Error(errors.map((error) => error.message).join('\n'));
  }

  await fsp.mkdir(context.worktreeRoot, { recursive: true });
  const candidate = await resolveCandidateDirectory(
    context,
    request.worktreeName,
    request.mode === 'new' ? request.branchName : ''
  );
  if (!request.returnAfterDirectoryCreated) return attachGitWorktreeToCandidate(context, candidate, request);

  await fsp.mkdir(candidate.directory, { recursive: false });
  const created = startedWorktree(
    candidate,
    request.mode === 'existing' ? request.branchName || cleanBranchName(request.existingBranch) : candidate.branch,
    ''
  );
  void worktreeBootstraps.run(bootstrapStateKey(candidate.directory), async () => {
    try {
      await attachGitWorktreeToCandidate(context, candidate, request);
    } catch (error) {
      setWorktreeBootstrapState(candidate.directory, 'failed', 'directory-created', messageOf(error));
      await cleanupFailedFastWorktreeCreate(context, candidate);
      console.warn('Background worktree creation failed:', messageOf(error));
    }
  });
  return created;
}

export async function getWorktreeBootstrapStatus(directory) {
  const key = bootstrapStateKey(directory);
  if (!key) throw new Error('Worktree directory is required');
  return worktreeBootstrapState.get(key) ?? createWorktreeBootstrapState('ready', 'setup-ready');
}

export async function removeWorktree(directory, input = {}) {
  const targetDirectory = normalizeDirectoryPath(input?.directory);
  if (!targetDirectory) throw new Error('Worktree directory is required');
  await worktreeBootstraps.idle(bootstrapStateKey(targetDirectory));

  const { primaryWorktree } = await resolveWorktreeProjectContext(directory);
  const targetCanonical = await canonicalPath(targetDirectory);
  if (targetCanonical === await canonicalPath(primaryWorktree)) {
    throw new Error('Cannot remove the primary workspace');
  }

  // Only a worktree Git knows is removed; any other folder is not ours to delete.
  for (const { worktree } of await listWorktreeEntries(primaryWorktree)) {
    if (await canonicalPath(worktree) !== targetCanonical) continue;
    await runGitCommandOrThrow(
      primaryWorktree,
      ['worktree', 'remove', ...(input.force === true ? ['--force'] : []), worktree],
      'Failed to remove git worktree'
    );
    worktreeBootstrapState.delete(bootstrapStateKey(worktree));
    return true;
  }
  throw new Error('Git worktree was not found');
}

/**
 * Resolve a log base ref using local-first semantics.
 *
 * - If `from` is falsy / whitespace → return undefined.
 * - If the local ref resolves → return it unchanged (caller's intent preserved).
 * - If the local ref is absent but `origin/<from>` exists → return `origin/<from>`
 *   (common when the user has never checked out the base branch locally).
 * - If neither resolves → return `from` unchanged so git surfaces a meaningful error.
 *
 * @param {string | undefined} from   - The raw `from` option value.
 * @param {(ref: string) => Promise<boolean>} checkRef - Returns true when the ref resolves.
 * @returns {Promise<string | undefined>}
 */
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

export async function renameBranch(directory, oldName, newName) {
  const { git, repoRoot } = await createRepositoryGitContext(directory);
  const oldBranch = cleanBranchName(trimmed(oldName));
  const newBranch = cleanBranchName(trimmed(newName));
  const remote = await rawOrEmpty(git, ['config', '--get', `branch.${oldBranch}.remote`]);
  const merge = cleanBranchName(await rawOrEmpty(git, ['config', '--get', `branch.${oldBranch}.merge`]));

  await git.raw(['branch', '-m', oldName, newName]);
  if (remote && merge && newBranch) {
    await setUpstream(repoRoot, newBranch, { remote, branch: merge === oldBranch ? newBranch : merge });
  }
  return { success: true, branch: newName };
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
    // The resolution left this commit empty. If skipping it fails too, the rebase may be complete.
    await step('--skip').catch(() => undefined);
    return { success: true, conflict: false };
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

export async function getCommitFileDiff(directory, hash, filePath, isBinary) {
  if (!directory || !hash || !filePath) {
    throw new Error('directory, hash, and path are required for getCommitFileDiff');
  }
  if (isBinary) return { original: '', modified: '', isBinary: true };

  const { directoryPath, repoRoot } = await createRepositoryGitContext(directory);
  const candidates = unique([path.resolve(repoRoot, filePath), path.resolve(directoryPath, filePath)])
    .filter((candidate) => candidate !== repoRoot && isInsideOrSameDirectory(repoRoot, candidate))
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
