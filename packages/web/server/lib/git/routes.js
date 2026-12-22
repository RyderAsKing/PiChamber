const COMMIT_HASH = /^[0-9a-fA-F]{7,40}$/;

class InvalidGitRequest extends Error {}

function requireInput(valid, message) {
  if (!valid) throw new InvalidGitRequest(message);
}

const isText = (value) => typeof value === 'string' && value !== '';

function readDirectory(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === 'string' ? raw.trim() : '';
}

function readContextLines(value) {
  const lines = value ? parseInt(String(value), 10) : undefined;
  return Number.isFinite(lines) ? lines : 3;
}

function readCommitHash(req) {
  const hash = req.body?.hash;
  requireInput(isText(hash) && COMMIT_HASH.test(hash), 'Invalid commit hash');
  return hash;
}

function readFilePaths(req) {
  const { path, paths } = req.body || {};
  const filePaths = Array.isArray(paths) ? paths : [path];
  requireInput(filePaths.some((value) => typeof value === 'string' && value.trim()), 'path parameter is required');
  return filePaths;
}

function gitErrorText(error) {
  const parts = [error?.message, error?.stderr, error?.stdout]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter(Boolean);
  return parts.length ? parts.join('\n') : String(error ?? '');
}

const isNonRepoGitError = (error) => /not a git repository/i.test(gitErrorText(error));

const nonRepoStatusPayload = () => ({
  isGitRepository: false,
  files: [],
  branch: null,
  ahead: 0,
  behind: 0,
});

export function registerGitRoutes(app) {
  /**
   * One Git route. `run(git, directory, req)` returns the JSON answer. A failure answers `failureStatus` with Git's
   * own message, or `Failed to <task>` when it has none.
   */
  const route = (method, path, task, run, { successStatus = 200, failureStatus = 500 } = {}) => {
    app[method](`/api/git/${path}`, async (req, res) => {
      const git = await import('./index.js');
      try {
        const directory = readDirectory(req.query.directory);
        requireInput(directory, 'directory parameter is required');
        const answer = await run(git, directory, req);
        res.status(successStatus).json(answer);
      } catch (error) {
        if (error instanceof InvalidGitRequest) {
          return res.status(400).json({ error: error.message });
        }
        console.error(`Failed to ${task}:`, error);
        res.status(error.statusCode || failureStatus).json({
          error: error.message || `Failed to ${task}`,
          ...(typeof error.code === 'string' ? { code: error.code } : {}),
          ...(typeof error.currentBranch === 'string' || error.currentBranch === null
            ? { currentBranch: error.currentBranch }
            : {}),
        });
      }
    });
  };

  // A folder that is no repository must not abort callers that go through every project (the sidebar does).
  const orNonRepository = async (payload, run) => {
    try {
      return await run();
    } catch (error) {
      if (!isNonRepoGitError(error)) throw error;
      console.warn('Git treated a path as not a repository:', gitErrorText(error));
      return payload;
    }
  };

  route('get', 'check', 'check git repository', (git, directory) => (
    orNonRepository({ isGitRepository: false }, async () => ({ isGitRepository: await git.isGitRepository(directory) }))
  ));

  route('post', 'init', 'initialize Git repository', (git, directory) => git.initRepository(directory), { failureStatus: 400 });

  route('get', 'status', 'get git status', (git, directory, req) => (
    orNonRepository(nonRepoStatusPayload(), async () => {
      if (!await git.isGitRepository(directory)) return nonRepoStatusPayload();
      return git.getStatus(directory, { mode: req.query.mode === 'light' ? 'light' : undefined });
    })
  ));

  route('get', 'worktrees', 'list git worktrees', async (git, directory) => ({ worktrees: await git.getWorktrees(directory) }));

  route('post', 'worktrees/validate', 'validate git worktree', (git, directory, req) => (
    git.validateWorktreeCreate(directory, req.body ?? {})
  ), { failureStatus: 400 });

  route('post', 'worktrees', 'create git worktree', (git, directory, req) => (
    git.createWorktree(directory, req.body ?? {})
  ), { successStatus: 201, failureStatus: 400 });

  route('delete', 'worktrees', 'remove git worktree', async (git, directory, req) => {
    const worktreeDirectory = readDirectory(req.body?.directory);
    requireInput(worktreeDirectory, 'worktree directory is required');
    return { success: await git.removeWorktree(directory, { directory: worktreeDirectory, force: req.body.force === true }) };
  }, { failureStatus: 400 });

  route('get', 'worktrees/bootstrap-status', 'get git worktree bootstrap status', (git, directory) => (
    git.getWorktreeBootstrapStatus(directory)
  ));

  route('get', 'diff', 'get git diff', async (git, directory, req) => {
    const { path } = req.query;
    requireInput(isText(path), 'path parameter is required');
    let source;
    try {
      source = git.resolveDiffSource({ source: req.query.source, staged: req.query.staged === 'true' });
    } catch (error) {
      throw new InvalidGitRequest(error.message);
    }
    return { diff: await git.getDiff(directory, { path, source, contextLines: readContextLines(req.query.context) }) };
  });

  route('get', 'file-diff', 'get git file diff', async (git, directory, req) => {
    const { path } = req.query;
    requireInput(isText(path), 'path parameter is required');
    return git.getFileDiff(directory, { path, staged: req.query.staged === 'true' });
  });

  route('get', 'range-diff', 'get git range diff', async (git, directory, req) => {
    const { base, head, path } = req.query;
    requireInput(isText(base) && isText(head), 'base and head parameters are required');
    return {
      diff: await git.getRangeDiff(directory, {
        base,
        head,
        path: isText(path) ? path : undefined,
        contextLines: readContextLines(req.query.context),
      }),
    };
  });

  route('post', 'revert', 'revert git file', async (git, directory, req) => {
    const { path, scope } = req.body || {};
    requireInput(isText(path), 'path parameter is required');
    await git.revertFile(directory, path, { scope });
    return { success: true };
  });

  route('post', 'stage', 'stage git file', async (git, directory, req) => {
    await git.stageFiles(directory, readFilePaths(req));
    return { success: true };
  });

  route('post', 'unstage', 'unstage git file', async (git, directory, req) => {
    await git.unstageFiles(directory, readFilePaths(req));
    return { success: true };
  });

  route('post', 'pull', 'pull from remote', (git, directory, req) => git.pull(directory, req.body));
  route('post', 'push', 'push to remote', (git, directory, req) => git.push(directory, req.body));
  route('post', 'fetch', 'fetch from remote', (git, directory, req) => git.fetch(directory, req.body));
  route('get', 'remotes', 'get remotes', (git, directory) => git.getRemotes(directory));

  route('get', 'stashes', 'list stashes', async (git, directory) => ({ stashes: await git.listStashes(directory) }));
  route('post', 'stashes/file-counts', 'count stash files', async (git, directory, req) => (
    { counts: await git.countStashFiles(directory, req.body?.refs) }
  ));
  route('post', 'stash', 'stash changes', (git, directory, req) => git.stashPush(directory, req.body));
  route('post', 'stash/apply', 'apply stash', (git, directory, req) => git.stashApply(directory, req.body));
  route('post', 'stash/pop', 'pop stash', (git, directory, req) => git.stashPop(directory, req.body));
  route('post', 'stash/drop', 'drop stash', (git, directory, req) => git.stashDrop(directory, req.body));

  route('post', 'rebase', 'rebase', (git, directory, req) => git.rebase(directory, req.body));
  route('post', 'rebase/abort', 'abort rebase', (git, directory) => git.abortRebase(directory));
  route('post', 'rebase/continue', 'continue rebase', (git, directory) => git.continueRebase(directory));
  route('post', 'merge', 'merge', (git, directory, req) => git.merge(directory, req.body));
  route('post', 'merge/abort', 'abort merge', (git, directory) => git.abortMerge(directory));
  route('post', 'merge/continue', 'continue merge', (git, directory) => git.continueMerge(directory));
  route('get', 'conflict-details', 'get conflict details', (git, directory) => git.getConflictDetails(directory));

  route('post', 'commit', 'create commit', (git, directory, req) => {
    const { message, addAll, files, stageFiles } = req.body || {};
    requireInput(message, 'message is required');
    return git.commit(directory, message, { addAll, files, stageFiles });
  });

  route('get', 'branches', 'get branches', (git, directory) => git.getBranches(directory));

  route('post', 'branches', 'create branch', (git, directory, req) => {
    const { name, startPoint } = req.body || {};
    requireInput(name, 'name is required');
    return git.createBranch(directory, name, { startPoint });
  });

  route('put', 'branches/rename', 'rename branch', (git, directory, req) => {
    const { oldName, newName } = req.body || {};
    requireInput(oldName, 'oldName is required');
    requireInput(newName, 'newName is required');
    return git.renameBranch(directory, oldName, newName);
  });

  route('post', 'checkout', 'checkout branch', (git, directory, req) => {
    const body = req.body || {};
    const { branch, expectedCurrent, localOnly } = body;
    const hasExpectedCurrent = Object.hasOwn(body, 'expectedCurrent');
    requireInput(typeof branch === 'string' && branch.trim(), 'branch is required');
    requireInput(
      !hasExpectedCurrent || expectedCurrent === null || typeof expectedCurrent === 'string',
      'expectedCurrent must be a branch name or null',
    );
    requireInput(localOnly === undefined || typeof localOnly === 'boolean', 'localOnly must be a boolean');
    return git.checkoutBranch(directory, branch, {
      ...(hasExpectedCurrent ? { expectedCurrent } : {}),
      ...(localOnly ? { localOnly: true } : {}),
    });
  });

  route('post', 'checkout-commit', 'checkout commit', (git, directory, req) => git.checkoutCommit(directory, readCommitHash(req)));
  route('post', 'cherry-pick', 'cherry-pick', (git, directory, req) => git.cherryPick(directory, readCommitHash(req)));
  route('post', 'revert-commit', 'revert commit', (git, directory, req) => git.revertCommit(directory, readCommitHash(req)));

  route('post', 'reset-to-commit', 'reset', (git, directory, req) => {
    const hash = readCommitHash(req);
    const { mode, force } = req.body;
    requireInput(['soft', 'mixed', 'hard'].includes(mode), 'mode must be soft, mixed, or hard');
    return git.resetToCommit(directory, hash, mode, force === true);
  });

  route('get', 'log', 'get commit log', (git, directory, req) => {
    const { maxCount, from, to, file, all } = req.query;
    return git.getLog(directory, {
      maxCount: maxCount ? parseInt(maxCount, 10) : undefined,
      from,
      to,
      file,
      all: all === 'true',
    });
  });

  route('get', 'commit-files', 'get commit files', (git, directory, req) => {
    requireInput(req.query.hash, 'hash parameter is required');
    return git.getCommitFiles(directory, req.query.hash);
  });

  route('get', 'commit-file-diff', 'get commit file diff', (git, directory, req) => {
    const { hash, path, binary } = req.query;
    requireInput(isText(hash), 'hash parameter is required');
    requireInput(COMMIT_HASH.test(hash), 'hash must be a valid commit SHA');
    requireInput(isText(path), 'path parameter is required');
    return git.getCommitFileDiff(directory, hash, path, binary === 'true');
  });
}
