/** Repo scope resolution, repository metadata and viewer rights (§4). See DOCUMENTATION.md. */

import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createTtlCache } from '../ttl-cache.js';
import { createRepoCache } from './repo-cache.js';
import { isSupportedHost } from './client.js';
import { failed } from './errors.js';

const execFileAsync = promisify(execFile);

const SCOPE_CACHE_TTL_MS = 30_000;
const REPO_INFO_TTL_MS = 5 * 60_000;
const GIT_TIMEOUT_MS = 10_000;

const NESTED_MAX_DEPTH = 4;
const NESTED_MAX_REPOS = 50;
const NESTED_MAX_DIRS = 5000;
const NESTED_BUDGET_MS = 2000;

const SKIP_DIR_NAMES = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt',
  'target', 'vendor', '__pycache__', '.venv', 'venv', '.tox', '.gradle',
  '.idea', '.vscode', 'Pods', 'DerivedData',
]);

export const isValidOwnerOrRepo = (value) => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(value);

const toRepo = (host, [owner, repo, ...rest]) => (
  host && rest.length === 0 && isValidOwnerOrRepo(owner) && isValidOwnerOrRepo(repo)
    ? { host: host.toLowerCase(), owner, repo }
    : null
);

/**
 * Parse `host/owner/name` repo params. Returns `{ host, owner, repo }` or null.
 */
export const parseRepoRef = (value) => {
  const [host, ...names] = String(value ?? '').split('/').map((part) => part.trim());
  return /^[A-Za-z0-9.-]+(?::\d+)?$/.test(host) ? toRepo(host, names) : null;
};

const formatRepoRef = ({ host, owner, repo }) => `${host}/${owner}/${repo}`;

/** Strip credentials/userinfo from a remote URL before it leaves the server. */
const redactRemoteUrl = (url) => {
  if (!url) return null;
  if (url.includes('://')) {
    if (!URL.canParse(url)) return null;
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  }
  // scp-like `[user@]host:path`: only the plain `git@` says nothing secret.
  return url.startsWith('git@') ? url : url.replace(/^[^@/]*@/, '');
};

/**
 * Parse a git remote URL into `{ host, owner, repo }`. Supports https/http
 * (with optional port, credentials, `.git` suffix), `ssh://` (with optional
 * user/port), and scp-like `git@host:owner/repo(.git)`. Returns null when
 * the URL is not a parseable owner/repo reference.
 */
const parseRemoteUrl = (url) => {
  let [, host, pathname] = /^(?:[^@/:\s]+@)?([^@:/\s]+):(.*)$/.exec(url) ?? [];
  if (/^(https?|ssh|git):\/\//i.test(url)) {
    if (!URL.canParse(url)) return null;
    ({ hostname: host, pathname } = new URL(url));
  }
  if (!host) return null;
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // Not percent-encoded: use it as written.
  }
  return toRepo(host, pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/').filter(Boolean));
};

/**
 * Runs git without a shell or any prompt. Never throws: a command that fails
 * answers `success: false` with what it printed.
 */
export const runGit = async (cwd, args, { input = '', timeout = GIT_TIMEOUT_MS } = {}) => {
  const running = execFileAsync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' },
    timeout,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  // Git may stop reading early; its exit code tells what happened.
  running.child.stdin?.on('error', () => {});
  running.child.stdin?.end(input);
  return running.then(
    ({ stdout }) => ({ success: true, stdout }),
    (error) => ({ success: false, stdout: String(error?.stdout || '') }),
  );
};

/** The configured remotes; the address to fetch from, or else the one to push to. */
const readRemotes = async (directory) => {
  const remotes = new Map();
  for (const line of (await runGit(directory, ['remote', '-v'])).stdout.split('\n')) {
    const [, name, url, direction] = /^(\S+)\s+(\S+)\s+\((fetch|push)\)\s*$/.exec(line.trim()) ?? [];
    if (!name) continue;
    const remote = remotes.get(name) ?? { name };
    remote[direction] ??= url;
    remotes.set(name, remote);
  }
  return [...remotes.values()].map(({ name, fetch, push }) => ({ name, url: fetch || push, ...parseRemoteUrl(fetch || push) }));
};

const readFirstLine = async (directory, args) => {
  const { success, stdout } = await runGit(directory, args);
  return (success && stdout.trim().split('\n')[0].trim()) || null;
};

const readTrackingRemote = async (directory) => {
  const ref = await readFirstLine(directory, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  return ref?.includes('/') ? ref.slice(0, ref.indexOf('/')) : null;
};

const pathExists = (candidate) => fsp.stat(candidate).then(() => true, () => false);

const findEnclosingRepo = async (topLevel) => {
  const home = path.resolve(os.homedir());
  let current = topLevel;
  while (current !== path.dirname(current)) {
    current = path.dirname(current);
    if (await pathExists(path.join(current, '.git'))) return current;
    if (current === home) return null;
  }
  return null;
};

const readSubmodulePaths = async (root) => {
  const text = await fsp.readFile(path.join(root, '.gitmodules'), 'utf8').catch(() => '');
  return new Set([...text.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)].map(([, submodulePath]) => path.resolve(root, submodulePath)));
};

/** Repositories below `root`, breadth first within the bounds above, without ignored ones. */
const findNestedRepos = async (root, { isRepoRoot }) => {
  const nested = [];
  const queue = [{ directory: root, depth: 0 }];
  const deadline = Date.now() + NESTED_BUDGET_MS;
  let visited = 0;
  while (queue.length > 0 && Date.now() <= deadline && visited < NESTED_MAX_DIRS && nested.length < NESTED_MAX_REPOS) {
    const { directory, depth } = queue.shift();
    visited += 1;
    const entries = await fsp.readdir(directory, { withFileTypes: true }).catch(() => []);
    if (entries.some((entry) => entry.name === '.git') && !(directory === root && isRepoRoot)) {
      nested.push(directory);
    } else if (depth < NESTED_MAX_DEPTH) {
      for (const entry of entries) {
        if (entry.isDirectory() && !SKIP_DIR_NAMES.has(entry.name)) {
          queue.push({ directory: path.join(directory, entry.name), depth: depth + 1 });
        }
      }
    }
  }
  const truncated = queue.length > 0;
  if (nested.length === 0) return { repos: [], truncated };

  const submodules = await readSubmodulePaths(root);
  // One git spawn for all of them; when it fails, none count as ignored.
  const ignored = isRepoRoot
    ? (await runGit(root, ['check-ignore', '-z', '--stdin'], { input: nested.map((repoPath) => path.relative(root, repoPath)).join('\0') })).stdout
    : '';
  const ignoredPaths = new Set(ignored.split('\0').filter(Boolean).map((line) => path.resolve(root, line)));
  return {
    repos: nested.filter((repoPath) => !ignoredPaths.has(repoPath)).map((repoPath) => ({ path: repoPath, submodule: submodules.has(repoPath) })),
    truncated,
  };
};

const describeLocalRepo = async (repoPath, kind, { root, trackingRemote, submodule = false }) => {
  const remotes = await readRemotes(repoPath);
  const onGitHub = remotes.filter((remote) => isSupportedHost(remote.host));
  const preferred = [trackingRemote, 'origin', 'upstream']
    .map((name) => onGitHub.find((remote) => remote.name === name))
    .find(Boolean);
  const chosen = preferred ?? onGitHub[0] ?? remotes[0];
  return {
    kind,
    path: repoPath,
    relativePath: path.relative(root, repoPath) || '.',
    submodule,
    fork: null,
    disabledReason: remotes.length === 0 ? 'no-remote' : (onGitHub.length === 0 ? 'not-github' : null),
    host: chosen?.host ?? null,
    owner: chosen?.owner ?? null,
    repo: chosen?.repo ?? null,
    remote: chosen?.name ?? null,
    remoteUrl: redactRemoteUrl(chosen?.url),
    remotes: onGitHub.length > 0 ? remotes.map((remote) => remote.name) : undefined,
  };
};

const normalizeDirectory = (directory) => (
  directory === '~' || directory.startsWith('~/') ? path.join(os.homedir(), directory.slice(1)) : path.resolve(directory)
);

const readScope = async (directory) => {
  const stats = await fsp.stat(directory).catch(() => null);
  if (!stats) throw failed('Directory not found.');
  if (!stats.isDirectory()) throw failed('Specified path is not a directory.');

  const topLevel = await readFirstLine(directory, ['rev-parse', '--show-toplevel']);
  const root = topLevel || directory;
  const branch = await readFirstLine(root, ['branch', '--show-current']);
  const trackingRemote = topLevel && await readTrackingRemote(topLevel);
  const repositories = [];
  if (topLevel) {
    repositories.push(await describeLocalRepo(topLevel, 'containing', { root, trackingRemote }));
    const enclosing = await findEnclosingRepo(topLevel);
    if (enclosing) repositories.push(await describeLocalRepo(enclosing, 'enclosing', { root, trackingRemote }));
  }
  const { repos, truncated } = await findNestedRepos(root, { isRepoRoot: Boolean(topLevel) });
  for (const { path: repoPath, submodule } of repos) {
    repositories.push(await describeLocalRepo(repoPath, 'nested', { root, trackingRemote, submodule }));
  }
  const containing = repositories.find((entry) => entry.kind === 'containing' && isSupportedHost(entry.host));
  return {
    directory,
    topLevel,
    branch,
    repositories,
    truncated,
    defaultSelection: containing ? formatRepoRef(containing) : null,
    fetchedAt: Date.now(),
  };
};

export const createRepoScopeResolver = () => {
  const scopes = createTtlCache({ ttlMs: SCOPE_CACHE_TTL_MS, maxEntries: 200 });
  return {
    async resolveScope(directory) {
      const normalized = normalizeDirectory(directory);
      return (await scopes.getOrLoad(normalized, () => readScope(normalized))).value;
    },
    /** Forgets one directory, or every one. */
    invalidate(directory) {
      if (directory) scopes.invalidate((key) => key === normalizeDirectory(directory));
      else scopes.clear();
    },
  };
};

/**
 * Allow-list check: the repository the resolver found for this directory that
 * the parsed `repo` param names, if any.
 */
export const matchAllowedRepo = (scope, repo) => scope.repositories.find((entry) => (
  entry.host && formatRepoRef(entry).toLowerCase() === formatRepoRef(repo).toLowerCase()
));

/** Rights GitHub reports for the viewer, strongest first. */
const PERMISSION_LEVELS = ['admin', 'maintain', 'push', 'triage', 'pull'];

/**
 * What a permission level allows. `canComment` follows read access: only
 * allow-listed repos the viewer can reach are asked about. Without a level
 * every action stays enabled and the single attempt reports the server error.
 */
const describeRights = (permissions) => {
  const rank = PERMISSION_LEVELS.findIndex((level) => permissions?.[level] === true);
  const fallback = rank === -1;
  return {
    viewerPermission: { level: PERMISSION_LEVELS[rank] ?? null, fallback },
    capabilities: {
      canPush: rank <= PERMISSION_LEVELS.indexOf('push'),
      canTriage: rank <= PERMISSION_LEVELS.indexOf('triage'),
      canPull: true,
      canComment: true,
    },
  };
};

/**
 * Repository metadata via the API (`GET /repos/{owner}/{repo}`), cached per
 * account. Called only when a credential is available.
 */
export const createRepoInfoLoader = ({ client, resolveViewer }) => {
  const infos = createRepoCache({ ttlMs: REPO_INFO_TTL_MS, maxEntries: 200 });

  const getRepoInfo = (credential, repo) => infos.read(credential, repo, 'info', async () => {
    const body = await client.repoRequest(credential, repo, '', 'repository lookup');
    const parent = toRepo(repo.host, String(body?.parent?.full_name ?? '').split('/'));
    return {
      defaultBranch: body?.default_branch || null,
      isFork: body?.fork === true,
      parent: parent && { owner: parent.owner, repo: parent.repo },
      permissions: body?.permissions,
    };
  });

  return {
    getRepoInfo,
    /** Who the viewer is and what they may do here. A failed lookup never throws. */
    async loadViewer(credential, repo) {
      const [info, viewerLogin] = await Promise.all([
        getRepoInfo(credential, repo).catch(() => null),
        resolveViewer(credential),
      ]);
      return { ...describeRights(info?.permissions), viewerLogin };
    },
    invalidate: infos.invalidate,
  };
};
