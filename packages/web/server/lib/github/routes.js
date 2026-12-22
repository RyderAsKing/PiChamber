/** Thin Express adapter for `/api/github/*` (§5.3). See DOCUMENTATION.md. */

import { createChecksService } from './checks.js';
import { createGitHubClient } from './client.js';
import { buildFailedChecksContext, buildIssueContext, buildPullContext, buildReviewThreadsContext } from './context.js';
import { createCredentialStore } from './credential.js';
import { failed, inputError, isGitHubIntegrationError, unavailable } from './errors.js';
import { createGhCli } from './gh-cli.js';
import { createIssuesService } from './issues.js';
import { createPullsService } from './pulls.js';
import { mapInBatches, requireOneOf, requirePositive } from './repo-items.js';
import { createRepoInfoLoader, createRepoScopeResolver, matchAllowedRepo, parseRepoRef, runGit } from './repo-scope.js';
import { createTemplatesService } from './templates.js';

// Fork enrichment fan-out is paced so a large scope cannot burst dozens of
// concurrent API calls on first load (repeat loads hit the repo-info cache).
const SCOPE_ENRICH_CONCURRENCY = 4;
const CHECKOUT_GIT_TIMEOUT_MS = 60_000;

const THREAD_ACTIONS = ['reply', 'resolve', 'unresolve'];
const CONTEXT_TYPES = ['issue', 'pr', 'checks', 'threads'];

/** A trimmed text param from the query or the body. */
const readParam = (req, name) => {
  const fromQuery = [req.query[name]].flat()[0];
  const value = typeof fromQuery === 'string' && fromQuery.trim() ? fromQuery : req.body?.[name];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
};

const requireDirectory = (req) => {
  const directory = readParam(req, 'directory');
  if (!directory) throw inputError('directory parameter is required.');
  return directory;
};

const requireRepoRef = (req) => {
  const param = readParam(req, 'repo');
  if (!param) throw inputError('repo parameter is required (host/owner/name).');
  const ref = parseRepoRef(param);
  if (!ref) throw inputError('repo must be host/owner/name with valid owner and repo names.');
  return ref;
};

const toRepo = ({ host, owner, repo }) => ({ host, owner, repo });

const sendError = (res, error) => {
  if (isGitHubIntegrationError(error)) return res.status(error.status).json({ error: error.body });
  console.error('GitHub route failed:', error?.message || error);
  return res.status(502).json({ error: { kind: 'failed', message: 'GitHub request failed unexpectedly.' } });
};

const slugifyBranchPart = (value) => value
  .toLowerCase()
  .replace(/[^a-z0-9_-]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 40) || 'pr';

/** Brings the pull request's head into its own local branch, in a new worktree or the open folder. */
const checkoutPull = async ({ scope, remote, number, headRef, inPlace }) => {
  const { directory } = scope;
  const git = (...args) => runGit(scope.topLevel || directory, args, { timeout: CHECKOUT_GIT_TIMEOUT_MS });
  const branch = `pr-${number}-${slugifyBranchPart(headRef)}`;
  if (!(await git('fetch', remote || 'origin', `refs/pull/${number}/head`)).success) {
    throw failed('Could not fetch the pull request head from the remote.');
  }
  const headSha = (await git('rev-parse', 'FETCH_HEAD')).stdout.trim();
  if (!headSha) throw failed('Could not resolve the fetched pull request head.');
  const { checkoutBranch, createWorktree, getWorktrees, validateWorktreeCreate } = await import('../git/service.js');

  const branchExists = (await git('show-ref', '--verify', '--quiet', `refs/heads/${branch}`)).success;
  const worktree = branchExists
    ? await getWorktrees(directory).then((all) => all.find((entry) => !entry.prunable && entry.branch === branch), () => undefined)
    : undefined;
  const result = { branch, headSha, fetchedAt: Date.now() };
  if (worktree && !inPlace) return { ...result, path: worktree.path, worktree, reused: true };

  // Only move a leftover branch the head contains, and that no folder has open:
  // local commits are never discarded.
  if (branchExists && !worktree && (await git('merge-base', '--is-ancestor', branch, headSha)).success) {
    await git('branch', '-f', branch, headSha);
  }
  if (inPlace) {
    if (!branchExists && !(await git('branch', branch, headSha)).success) {
      throw failed('Could not create the local pull request branch.');
    }
    await checkoutBranch(directory, branch);
    return { ...result, path: directory };
  }
  const input = branchExists
    ? { mode: 'existing', existingBranch: branch }
    : { mode: 'new', branchName: branch, startRef: headSha };
  const { ok, errors } = await validateWorktreeCreate(directory, input);
  if (!ok) throw failed(errors[0].message);
  const created = await createWorktree(directory, input);
  return { ...result, path: created.path, worktree: created };
};

export const registerGitHubRoutes = (app, { ghCli = createGhCli(), client = createGitHubClient() } = {}) => {
  const credentials = createCredentialStore({ ghCli, client });
  const { resolveViewer } = credentials;
  const scopes = createRepoScopeResolver();
  const repoInfo = createRepoInfoLoader({ client, resolveViewer });
  const { loadViewer } = repoInfo;
  const pulls = createPullsService({ client, resolveViewer, loadViewer });
  const issues = createIssuesService({ client, resolveViewer, loadViewer });
  const checks = createChecksService({ client });
  const templates = createTemplatesService({ client });

  /** Answers with what `run` returns, or the error it throws. */
  const route = (method, path, run) => app[method](`/api/github${path}`, async (req, res) => {
    try {
      return res.json(await run(req));
    } catch (error) {
      return sendError(res, error);
    }
  });

  /**
   * A route about one repository, which must be one found for the directory.
   * `run` gets the pinned credential and the repository, and the number when
   * the path names one.
   */
  const repoRoute = (method, path, run) => route(method, path, async (req) => {
    const directory = requireDirectory(req);
    const ref = requireRepoRef(req);
    const scope = await scopes.resolveScope(directory);
    const entry = matchAllowedRepo(scope, ref);
    if (!entry) throw Object.assign(unavailable('no-access'), { status: 403 });
    return credentials.withPinnedCredential(entry.host, (credential) => {
      const number = path.includes(':number') ? requirePositive(req.params.number, 'Invalid number parameter.') : undefined;
      return run({ credential, repo: toRepo(entry), number, query: req.query, body: req.body ?? {}, params: req.params, scope, entry });
    });
  });

  route('get', '/status', async () => ({ installed: true, ...await ghCli.getStatus(), fetchedAt: Date.now() }));

  route('get', '/scope', async (req) => {
    const scope = await scopes.resolveScope(requireDirectory(req));
    // Best-effort fork enrichment: needs a credential, never fails scope.
    // Every entry is enriched (the UI reads fork/parent/defaultBranch for
    // whichever repository is selected).
    const byHost = Map.groupBy(scope.repositories.filter((entry) => entry.host), (entry) => entry.host);
    await Promise.allSettled([...byHost].map(([host, entries]) => credentials.withPinnedCredential(host, (credential) => (
      mapInBatches(entries, SCOPE_ENRICH_CONCURRENCY, async (entry) => {
        const info = await repoInfo.getRepoInfo(credential, toRepo(entry)).catch(() => null);
        entry.fork = info?.isFork ?? null;
        if (info) Object.assign(entry, { parent: info.parent, defaultBranch: info.defaultBranch });
      })
    ))));
    return scope;
  });

  route('get', '/pr-status', async (req) => {
    const scope = await scopes.resolveScope(requireDirectory(req));
    const branch = readParam(req, 'branch') || scope.branch;
    if (!branch) return { branch: null, pr: null, checks: null, fetchedAt: Date.now() };
    const containing = scope.repositories.find((entry) => entry.kind === 'containing' && entry.host);
    if (!containing) throw unavailable(scope.topLevel ? 'not-github' : 'no-repository');
    const repo = toRepo(containing);
    return credentials.withPinnedCredential(repo.host, async (credential) => {
      const defaultBranch = containing.defaultBranch
        || await repoInfo.getRepoInfo(credential, repo).then((info) => info.defaultBranch, () => null);
      const answer = { repo, branch, pr: null, defaultBranch, fetchedAt: Date.now() };
      if (branch === defaultBranch) return { ...answer, skippedDefaultBranch: true };
      answer.pr = await pulls.findPullForBranch(credential, repo, branch);
      if (answer.pr?.state !== 'open' || !answer.pr.headSha) return answer;
      const found = await checks.getChecks(credential, repo, answer.pr.headSha).catch(() => null);
      return { ...answer, checks: found?.summary || null, checksStale: found?.stale };
    });
  });

  repoRoute('get', '/pulls', ({ credential, repo, query }) => pulls.listPulls(credential, repo, query));
  repoRoute('post', '/pulls', ({ credential, repo, body }) => pulls.createPull(credential, repo, body));
  repoRoute('get', '/pulls/:number', ({ credential, repo, number }) => pulls.getPull(credential, repo, number));
  repoRoute('patch', '/pulls/:number', ({ credential, repo, number, body }) => pulls.updatePull(credential, repo, number, body));
  repoRoute('get', '/pulls/:number/files', ({ credential, repo, number, query }) => pulls.listFiles(credential, repo, number, query));
  repoRoute('get', '/pulls/:number/checks', async ({ credential, repo, number, query }) => (
    checks.getChecks(credential, repo, await pulls.getHeadSha(credential, repo, number), { details: query.details === 'full' })
  ));
  repoRoute('post', '/pulls/:number/actions', ({ credential, repo, number, body }) => (
    pulls.runAction(credential, repo, number, String(body.action || '').trim(), body)
  ));
  repoRoute('get', '/pulls/:number/comments', ({ credential, repo, number, query }) => pulls.listComments(credential, repo, number, query));
  repoRoute('post', '/pulls/:number/comments', ({ credential, repo, number, body }) => pulls.postComment(credential, repo, number, body));
  repoRoute('post', '/pulls/:number/reviews', ({ credential, repo, number, body }) => pulls.submitReview(credential, repo, number, body));
  repoRoute('post', '/pulls/:number/threads/:threadId', ({ credential, repo, number, body, params: { threadId } }) => {
    const message = 'A valid thread id and action (reply|resolve|unresolve) are required.';
    const action = requireOneOf(String(body.action || '').trim(), THREAD_ACTIONS, message);
    if (!threadId.trim() || threadId.length > 200) throw inputError(message);
    if (action !== 'reply') return pulls.setThreadResolved(credential, repo, number, threadId, action === 'resolve');
    const commentId = requirePositive(body.commentId ?? threadId, 'A numeric comment id is required to reply.');
    return pulls.replyToThread(credential, repo, number, commentId, body);
  });
  repoRoute('post', '/pulls/:number/checkout', async ({ credential, repo, number, body, scope, entry }) => {
    const { pr } = await pulls.getPull(credential, repo, number);
    if (!pr.head) throw failed('Pull request has no head branch.');
    const mode = body.mode === 'current' ? 'current' : 'worktree';
    return { ok: true, mode, ...await checkoutPull({ scope, remote: entry.remote, number, headRef: pr.head, inPlace: mode === 'current' }) };
  });

  repoRoute('get', '/issues', ({ credential, repo, query }) => issues.listIssues(credential, repo, query));
  repoRoute('post', '/issues', ({ credential, repo, body }) => issues.createIssue(credential, repo, body));
  repoRoute('get', '/issues/:number', ({ credential, repo, number }) => issues.getIssue(credential, repo, number));
  repoRoute('patch', '/issues/:number', ({ credential, repo, number, body }) => issues.updateIssue(credential, repo, number, body));
  repoRoute('get', '/issues/:number/comments', ({ credential, repo, number, query }) => issues.listComments(credential, repo, number, query));
  repoRoute('post', '/issues/:number/comments', ({ credential, repo, number, body }) => issues.postComment(credential, repo, number, body));
  repoRoute('get', '/meta', ({ credential, repo, query }) => {
    const kinds = typeof query.kinds === 'string' ? query.kinds.split(',').map((kind) => kind.trim()).filter(Boolean) : [];
    return issues.listMeta(credential, repo, kinds.length > 0 ? kinds : ['labels', 'assignees']);
  });
  repoRoute('get', '/templates', ({ credential, repo }) => templates.listIssueTemplates(credential, repo));

  repoRoute('get', '/checks/jobs', ({ credential, repo, query }) => checks.getJobSteps(credential, repo, query));
  repoRoute('get', '/checks/annotations', ({ credential, repo, query }) => checks.getAnnotations(credential, repo, query.checkRunId));
  repoRoute('post', '/checks/rerun', ({ credential, repo, body }) => checks.rerunFailed(credential, repo, body.runId));

  repoRoute('get', '/context', async ({ credential, repo, query }) => {
    const type = requireOneOf(String(query.type || '').trim(), CONTEXT_TYPES, 'Context type must be issue, pr, checks, or threads.');
    const number = requirePositive(query.number, 'A valid number is required.');
    const answer = (context) => ({ ...context, repo, number, fetchedAt: Date.now() });
    // Partial reads stay partial: a failed comments/files fetch is marked
    // in the context text, never silently rendered as "no comments".
    const orWarning = (promise, label) => promise.catch((error) => ({
      warning: `${label} could not be loaded (${error?.message || 'GitHub request failed'})`,
    }));
    if (type === 'issue') {
      const [{ issue }, { comments = [], warning }] = await Promise.all([
        issues.getIssue(credential, repo, number),
        orWarning(issues.listComments(credential, repo, number), 'Comments'),
      ]);
      return answer(buildIssueContext({ repo, issue, comments, warning }));
    }
    if (type === 'checks' && readParam({ query }, 'ref')) {
      return answer(buildFailedChecksContext({ repo, checks: await checks.getChecks(credential, repo, query.ref, { details: true }) }));
    }
    const pullRead = pulls.getPull(credential, repo, number);
    if (type === 'pr') {
      const includeDiff = ['true', '1'].includes(query.includeDiff);
      const [{ pr, threads }, { files = [], warning }] = await Promise.all([
        pullRead,
        orWarning(pulls.listFiles(credential, repo, number), 'Changed files'),
      ]);
      return answer(buildPullContext({ repo, pr, files, threads, includeDiff, warning }));
    }
    const { pr, threads } = await pullRead;
    if (type === 'threads') return answer(buildReviewThreadsContext({ repo, number, threads }));
    if (!pr.headSha) throw failed('Pull request has no head commit to check.');
    return answer(buildFailedChecksContext({ repo, checks: await checks.getChecks(credential, repo, pr.headSha, { details: true }) }));
  });

  route('post', '/invalidate', (req) => {
    const kind = readParam(req, 'kind') ?? 'all';
    const number = Number(req.body?.number ?? req.query.number ?? NaN);
    const item = Number.isInteger(number) ? number : undefined;
    const repo = parseRepoRef(readParam(req, 'repo'));
    const forget = {
      pulls: () => pulls.invalidate(undefined, repo, item),
      issues: () => issues.invalidate(undefined, repo, item),
      checks: () => checks.invalidate(undefined, repo),
      repo: () => {
        repoInfo.invalidate(undefined, repo);
        templates.invalidate(undefined, repo);
      },
    };
    for (const [name, run] of Object.entries(forget)) {
      if (kind === 'all' || kind === name) run();
    }
    scopes.invalidate(readParam(req, 'directory'));
    credentials.forgetViewers();
    return { ok: true, fetchedAt: Date.now() };
  });
};
