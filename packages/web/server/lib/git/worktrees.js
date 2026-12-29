import fs from 'fs';
import path from 'path';
import { isPathInside } from '../path-inside.js';
import {
  execFileAsync,
  fsp,
  linesOf,
  messageOf,
  normalizeDirectoryPath,
  runGitCommand,
  runGitCommandOrThrow,
  trimmed,
} from './command.js';
import { canonicalPath, cleanBranchName, localBranchExists, refExists, toGitPath } from './repository.js';
import { resolveCandidateDirectory, resolveWorktreeProjectContext } from './worktree-folder.js';
import {
  bootstrapStateKey,
  fetchRemoteBranchRef,
  queueWorktreeBootstrap,
  setWorktreeBootstrapState,
  worktreeBootstrapState,
  worktreeBootstraps,
} from './worktree-setup.js';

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
    // A jj workspace without commits is on `refs/jj/root`, which is no branch.
    branch: fields.get('branch')?.startsWith('refs/heads/') ? cleanBranchName(fields.get('branch')) : undefined,
    detached: fields.has('detached'),
    locked: fields.has('locked'),
    prunable: fields.has('prunable'),
  }];
});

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

/** The remote branch a name stands for, or null when a local branch has that very name. */
const resolveRemoteBranchRef = async (primaryWorktree, value) => {
  const parsed = parseRemoteBranchRef(value);
  if (!parsed || /^(?:refs\/)?remotes\//.test(value)) return parsed;
  return await localBranchExists(primaryWorktree, value) ? null : parsed;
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

const listWorktreeEntries = async (directory) => parseWorktreePorcelain(
  await runGitCommandOrThrow(directory, ['worktree', 'list', '--porcelain'], 'Failed to list git worktrees')
);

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
  if (candidateDirectory === worktreeRoot || !isPathInside(worktreeRoot, candidateDirectory)) return;

  const attached = await runGitCommand(candidateDirectory, ['rev-parse', '--is-inside-work-tree']);
  if (trimmed(attached.stdout) === 'true') return;

  // rmdir removes only an empty folder, so files somebody already put there stay.
  await fsp.rmdir(candidateDirectory).catch((error) => {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error?.code)) {
      console.warn('Failed to clean up empty worktree directory after creation failure:', messageOf(error));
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

/** Why a remote does not offer a branch, or null when it does. `url` asks an address that is no remote here yet. */
const findRemoteBranchProblem = async (primaryWorktree, { remote, branch, remoteRef }, url) => {
  const answer = await runGitCommand(primaryWorktree, ['ls-remote', '--heads', url || remote, `refs/heads/${branch}`]);
  if (!answer.success) return { code: 'remote_unreachable', message: `Unable to query remote ${remote}` };
  if (!trimmed(answer.stdout)) return { code: 'start_ref_not_found', message: `Remote branch not found: ${remoteRef}` };
  return null;
};

const JJ_TIMEOUT_MS = 5_000;

/**
 * What Jujutsu (jj) calls the workspaces of a repository it shares with git, by canonical path. jj keeps its
 * worktrees detached, so this is the only name they have. Empty when jj cannot say.
 */
const jjWorkspaceNames = async (primaryRoot) => {
  if (!fs.existsSync(path.join(primaryRoot, '.jj'))) return new Map();
  try {
    // Without --ignore-working-copy, listing would record the user's edits as a jj operation.
    // The repository is named by -R, not cwd, because Windows would run a jj.exe found in cwd.
    const { stdout } = await execFileAsync('jj', [
      '-R', primaryRoot, '--ignore-working-copy', '--no-pager', '--color', 'never',
      'workspace', 'list', '-T', '"[" ++ json(name) ++ "," ++ json(root) ++ "]\\n"',
    ], { windowsHide: true, timeout: JJ_TIMEOUT_MS });
    // jj has no path for a workspace that an older version made.
    const workspaces = linesOf(stdout).map((line) => JSON.parse(line)).filter(([, root]) => root);
    return new Map(await Promise.all(workspaces.map(async ([name, root]) => [await canonicalPath(root), name])));
  } catch {
    return new Map();
  }
};

/** `jjNames` asks jj for names to show, which starts a process; callers after paths or branches leave it out. */
export async function getWorktrees(directory, { jjNames = false } = {}) {
  const directoryPath = normalizeDirectoryPath(directory);
  if (!directoryPath || !fs.existsSync(directoryPath)) {
    throw new Error('Git worktree directory does not exist');
  }

  const primaryCanonical = await canonicalPath(await resolvePrimaryWorktreeRoot(directoryPath));
  const [entries, names] = await Promise.all([
    listWorktreeEntries(directoryPath),
    jjNames ? jjWorkspaceNames(primaryCanonical) : new Map(),
  ]);
  return Promise.all(entries.map(async (entry) => {
    const canonical = await canonicalPath(entry.worktree);
    const isPrimary = canonical === primaryCanonical;
    return {
      head: entry.head || '',
      name: (!isPrimary && names.get(canonical)) || path.basename(entry.worktree),
      branch: entry.branch || null,
      path: entry.worktree,
      isPrimary,
      detached: entry.detached || !entry.branch,
      locked: entry.locked,
      prunable: entry.prunable,
    };
  }));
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
