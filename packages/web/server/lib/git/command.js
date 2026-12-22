import simpleGit from 'simple-git';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { isExecutableFile } from '../tunnels/executable-search.js';

export const fsp = fs.promises;

export const execFileAsync = promisify(execFile);

const gpgconfCandidates = ['gpgconf', '/opt/homebrew/bin/gpgconf', '/usr/local/bin/gpgconf'];

export const GIT_OUTPUT_MAX_BYTES = 20 * 1024 * 1024;

export const trimmed = (value) => String(value || '').trim();

export const unique = (values) => Array.from(new Set(values));

export const linesOf = (text) => String(text || '').split('\n').map((line) => line.trim()).filter(Boolean);

export const trimmedList = (values) => values.map(trimmed).filter(Boolean);

export const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/** Runs the tasks of one key after each other. */
export const createKeyedQueue = () => {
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

export const normalizeDirectoryPath = (value) => {
  if (typeof value !== 'string') return value;
  const directory = value.trim();
  if (directory === '~') return os.homedir();
  if (directory.startsWith('~/') || directory.startsWith('~\\')) {
    return path.join(os.homedir(), directory.slice(2));
  }
  return directory;
};

export const requireGitDirectory = (value) => {
  const directory = normalizeDirectoryPath(value);
  if (typeof directory !== 'string' || !directory) throw new Error('Git directory is required');
  return directory;
};

// A `git.cmd` shim needs a shell to run; the `git.exe` beside it does not.
const preferGitExe = (candidate) => {
  const exe = candidate.replace(/\.(cmd|bat|com)$/i, '.exe');
  return exe !== candidate && isExecutableFile(exe) ? exe : candidate;
};

const findExecutables = (candidates) => trimmedList(candidates).map(preferGitExe).filter((candidate) => isExecutableFile(candidate));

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

export const resolveGitBinary = () => {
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

export const buildGitEnv = async () => {
  const env = { ...process.env };
  if (!trimmed(env.SSH_AUTH_SOCK)) {
    const resolved = await resolveSshAuthSockCached();
    if (resolved) env.SSH_AUTH_SOCK = resolved;
  }
  return env;
};

export const createGit = (directory) => {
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
export const rawOrEmpty = (git, args) => git.raw(args).then(trimmed, () => '');

/** simple-git reports a failure only when Git also wrote to stderr, so never ask this with `--quiet`. */
export const succeeds = (git, args) => git.raw(args).then(() => true, () => false);

export const parseGitErrorText = (error) => {
  // Some runtimes (notably Bun + simple-git GitError) surface the fatal text
  // primarily via message/toString; keep String(error) as a last resort so
  // "not a git repository" matching never misses and aborts callers.
  const fallback = !error?.message && error != null ? String(error) : '';
  return trimmedList([error?.stderr, error?.stdout, error?.message, fallback].filter((part) => typeof part === 'string')).join('\n');
};

export const isNotGitRepositoryError = (error) => /not a git repository/i.test(parseGitErrorText(error));

export const runGitCommand = async (cwd, args, extraEnv = {}) => {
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

export const runGitCommandOrThrow = async (cwd, args, fallbackMessage, extraEnv) => {
  const result = await runGitCommand(cwd, args, extraEnv);
  if (!result.success) throw new Error(result.message || fallbackMessage);
  return trimmed(result.stdout);
};
