import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { afterTest, request, serve } from '../http.test-kit.js';
import { createGitHubClient } from './client.js';
import { UNTRUSTED_POSTAMBLE } from './context.js';
import { createGhCli } from './gh-cli.js';
import { registerGitHubRoutes } from './routes.js';

const TOKEN = 'gho_made_up_token_for_tests';
const REPO = 'github.com/octocat/hello-world';
const FULL = 'application/vnd.github.full+json';

const folder = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-github-')));
const createRepository = (directory, remote = `https://${REPO}.git`) => {
  fs.mkdirSync(directory, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: directory });
  git('init', '--quiet', '--initial-branch=feature');
  if (remote) git('remote', 'add', 'origin', remote);
  return directory;
};

let directory;
beforeAll(() => { directory = createRepository(folder()); });
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));
afterEach(() => vi.useRealTimers());

/** An answer other than 200 with a JSON body. */
class Answer {
  constructor(status, body = {}, headers = {}) { Object.assign(this, { status, body, headers }); }
}
const noAccess = new Answer(404, { message: 'Not Found' });
const signedOut = { error: { kind: 'unavailable', reason: 'gh-unauthenticated' } };

/**
 * The routes, with a made-up GitHub and gh. `api` maps a request to its body,
 * an Answer or a function; a path is relative to the repository, and a GraphQL
 * request is named after its operation. Anything else is not found.
 */
const start = async (api = {}, { gh = {} } = {}) => {
  const sent = [];
  const commands = [];
  const cli = { version: '2.103.0', token: TOKEN, status: { hosts: {} }, ...gh };
  const fetchImpl = async (address, { method, headers, body }) => {
    const url = new URL(address);
    expect(url.origin).toBe('https://api.github.com');
    const payload = body && JSON.parse(body);
    const route = url.pathname === '/graphql'
      ? payload.query.match(/(?:query|mutation) (\w+)/)[1]
      : `${method} ${url.pathname.replace(/^\/repos\/octocat\/hello-world\/?/, '') || 'repository'}`;
    const entry = { route, query: Object.fromEntries(url.searchParams), body: payload, accept: headers.get('Accept'), token: headers.get('Authorization') };
    sent.push(entry);
    let answer = api[route] ?? noAccess;
    if (typeof answer === 'function') answer = await answer(entry);
    if (!(answer instanceof Answer)) answer = new Answer(200, answer);
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'Content-Type': 'application/json', ...answer.headers } });
  };
  const execFileAsync = async (binary, args) => {
    const command = args.join(' ');
    commands.push(command);
    expect(binary).toBe('/fake/gh');
    if (command === '--version') return { stdout: `gh version ${cli.version} (2026-01-01)\n` };
    if (command.startsWith('auth token')) {
      if (cli.token) return { stdout: `${cli.token}\n` };
      throw Object.assign(new Error('failed'), { stderr: `raw output with ${TOKEN}` });
    }
    if (typeof cli.status !== 'string') return { stdout: JSON.stringify(cli.status) };
    if (command.includes('--json')) throw Object.assign(new Error('failed'), { stderr: 'unknown flag: --json' });
    return { stdout: cli.status };
  };
  const app = express().use(express.json());
  registerGitHubRoutes(app, {
    ghCli: createGhCli({ execFileAsync, env: { GH_BINARY: '/fake/gh' }, platform: 'linux' }),
    client: createGitHubClient({ fetchImpl }),
  });
  const origin = await serve(app);
  const call = (method) => (address, values = {}) => {
    const fields = { directory, repo: REPO, ...values };
    const query = method === 'GET' ? `?${new URLSearchParams(JSON.parse(JSON.stringify(fields)))}` : '';
    return request(`${origin}/api/github/${address}${query}`, { method, body: method === 'GET' ? undefined : fields });
  };
  return { sent, commands, cli, get: call('GET'), post: call('POST'), patch: call('PATCH') };
};

const user = (login) => ({ login, id: 1, avatar_url: null });
const shown = (login) => ({ login, id: 1, avatarUrl: null });
const common = {
  html_url: 'https://github.com/x', state: 'open', user: user('octocat'), labels: [{ name: 'bug', color: 'ff0000' }], assignees: [user('ana')],
  body: 'Text', body_html: '<p>Text</p>',
};
const issue = (number, more) => ({ number, title: `Issue ${number}`, ...common, comments: 3, ...more });
const pull = (number, more) => ({
  number, title: `PR ${number}`, ...common, base: { ref: 'main' }, head: { ref: 'feature', sha: `sha${number}` }, requested_reviewers: [user('bo')], ...more,
});
const merged = { state: 'closed', merged_at: '2026-02-01T00:00:00Z' };
const reviewThreads = (nodes = []) => ({ data: { repository: { pullRequest: { id: 'PR_node', reviewThreads: { nodes } } } } });
const linkedPulls = (issueData = {}) => ({ data: { repository: { issue: issueData } } });

describe('the signed-in account', () => {
  const account = (more) => ({ state: 'success', active: true, login: 'octocat', scopes: 'gist, repo', ...more });
  const signedIn = { host: 'github.com', authenticated: true, login: 'octocat', scopes: ['gist', 'repo'] };
  const rejected = { ...signedIn, authenticated: false, login: null, scopes: [] };
  const plain = "github.com\n  ✓ Logged in to github.com account octocat (keyring)\n  - Token scopes: 'gist', 'repo'\n";

  it.each([
    ['one account', { hosts: { 'github.com': [account()] } }, [signedIn]],
    ['the active one of several', { hosts: { 'github.com': [account({ active: false, login: 'work' }), account()] } }, [signedIn]],
    ['a flat host', { hosts: { 'github.com': { user: 'octocat', tokenScopes: ['gist', 'repo'] } } }, [signedIn]],
    ['a list of hosts', { hosts: [{ hostname: 'github.com', user: 'octocat', scopes: 'gist,repo' }] }, [signedIn]],
    ['no account', { hosts: { 'github.com': [] } }, []],
    // gh hands out the active account's token, and exits with 0 even when GitHub rejected it.
    ['a rejected token beside a valid one', { hosts: { 'github.com': [account({ state: 'error', login: '', scopes: '' }), account({ active: false })] } }, [rejected]],
    ['a rejected token with a login', { hosts: { 'github.com': { ...account(), state: 'error' } } }, [{ ...signedIn, authenticated: false }]],
    ['an older gh without JSON', plain, [signedIn]],
    ['an older gh, signed out', 'github.com\n  You are not logged in\n', [rejected]],
  ])('reads %s', async (_name, status, hosts) => {
    const { get } = await start({}, { gh: { status } });
    expect((await get('status')).body).toMatchObject({ installed: true, version: '2.103.0', hosts });
  });

  it('refuses a gh that is too old, and says when it is signed out', async () => {
    const old = await start({}, { gh: { version: '2.3.9' } });
    expect(await old.get('status')).toMatchObject({ status: 503, body: { error: { kind: 'unavailable', reason: 'gh-outdated' } } });
    const { get, sent } = await start({}, { gh: { token: '' } });
    expect(await get('issues')).toMatchObject({ status: 503, body: signedOut });
    expect(sent).toEqual([]);
  });

  it('only ever reads from gh, and uses one account for a whole request', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { get, sent, commands, cli } = await start({
      '/user': user('octocat'),
      'GET issues/1': () => { cli.token = 'another-made-up-token'; return issue(1); },
      'GET issues': [],
    });
    await get('status');
    await get('issues/1');
    expect(new Set(sent.map(({ token }) => token))).toEqual(new Set([`Bearer ${TOKEN}`]));
    vi.advanceTimersByTime(31_000);
    await get('issues');
    expect(sent.at(-1).token).toBe('Bearer another-made-up-token');
    expect(new Set(commands)).toEqual(new Set(['--version', 'auth status --json hosts', 'auth token --hostname github.com']));
  });
});

describe('which repositories may be used', () => {
  it.each([
    [{ repo: 'github.com/Octocat/Hello-World' }, 200],
    [{ repo: 'github.com/evil/victim' }, 403],
    [{ repo: 'ghe.example.com/octocat/hello-world' }, 403],
    [{ repo: 'octocat/hello-world' }, 400],
    [{ repo: '' }, 400],
    [{ directory: '' }, 400],
  ])('%j answers %i', async (values, status) => {
    const { get, sent } = await start({ 'GET issues': [] });
    expect((await get('issues', values)).status).toBe(status);
    expect(sent).toHaveLength(status === 200 ? 1 : 0);
  });

  it.each([
    [`https://${REPO}`, `https://${REPO}`],
    [`https://user:made-up-password@${REPO}.git`, `https://${REPO}.git`],
    ['git@github.com:octocat/hello-world.git', 'git@github.com:octocat/hello-world.git'],
    ['ssh://git@github.com:22/octocat/hello-world.git', 'ssh://github.com:22/octocat/hello-world.git'],
    ['https://user:made-up-password@example.com/octocat/hello-world', 'https://example.com/octocat/hello-world', 'not-github'],
    ['https://github.com/octocat', 'https://github.com/octocat', 'not-github'],
    ['/local/path/to/repo', '/local/path/to/repo', 'not-github'],
    [null, null, 'no-remote'],
  ])('reads the remote %s without its password', async (remote, remoteUrl, disabledReason = null) => {
    const local = createRepository(folder(), remote);
    afterTest(() => fs.rmSync(local, { recursive: true, force: true }));
    const { get } = await start({ 'GET repository': { default_branch: 'main', fork: true, parent: { full_name: 'upstream/hello-world' } } });
    const { body } = await get('scope', { directory: local });
    expect(body).toMatchObject({ branch: 'feature', defaultSelection: disabledReason ? null : REPO });
    expect(body.repositories).toEqual([expect.objectContaining({ kind: 'containing', remoteUrl, disabledReason })]);
    if (!disabledReason) {
      expect(body.repositories[0]).toMatchObject({ owner: 'octocat', repo: 'hello-world', fork: true, parent: { owner: 'upstream' }, defaultBranch: 'main' });
    }
  });

  it('finds repositories around and inside the folder, but not ignored ones', async () => {
    const outer = folder();
    afterTest(() => fs.rmSync(outer, { recursive: true, force: true }));
    createRepository(outer, 'https://github.com/octocat/outer');
    const inner = createRepository(path.join(outer, 'inner'));
    for (const name of ['module', 'ignored', 'node_modules/package']) createRepository(path.join(inner, name), `https://github.com/octocat/${path.basename(name)}`);
    fs.writeFileSync(path.join(inner, '.gitmodules'), '[submodule "module"]\n\tpath = module\n');
    fs.writeFileSync(path.join(inner, '.gitignore'), 'ignored/\n');
    const { get } = await start();
    const { body } = await get('scope', { directory: inner });
    expect(body.repositories.map(({ kind, repo, submodule }) => [kind, repo, submodule])).toEqual([
      ['containing', 'hello-world', false], ['enclosing', 'outer', false], ['nested', 'module', true],
    ]);
  });
});

describe('when GitHub refuses', () => {
  const unavailable = (reason, more = { host: 'github.com' }) => ({ kind: 'unavailable', reason, ...more });
  it.each([
    [401, { message: 'Bad credentials' }, {}, 503, unavailable('gh-unauthenticated', {})],
    [403, { message: 'Forbidden' }, {}, 404, unavailable('no-access')],
    [403, { message: 'Needs the `repo` scope' }, {}, 403, unavailable('scope-missing', { host: 'github.com', scopes: ['repo'] })],
    [404, { message: 'Not Found' }, {}, 404, unavailable('no-access')],
    [403, { message: 'Slow down' }, { 'Retry-After': '90' }, 429, { kind: 'rate-limited', retryAt: 90_000 }],
    [403, {}, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': '120' }, 429, { kind: 'rate-limited', retryAt: 120_000 }],
    [429, { message: 'You hit a secondary rate limit' }, {}, 429, { kind: 'rate-limited', retryAt: 60_000 }],
    // GitHub can echo a request back; the token must not come along.
    [422, { message: `${TOKEN} is bad`, errors: [{ message: TOKEN }] }, {}, 502, { kind: 'failed', message: 'GitHub rejected the request: [redacted] is bad: [redacted]' }],
    [500, {}, {}, 502, { kind: 'failed', message: 'GitHub is temporarily unavailable (HTTP 500 during issue list).' }],
  ])('%i %j %j answers %i', async (upstream, body, headers, status, error) => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    const { get } = await start({ 'GET issues': new Answer(upstream, body, headers) });
    // Never an empty list.
    expect(await get('issues')).toMatchObject({ status, body: { error } });
    expect((await get('issues')).body).toEqual({ error });
  });

  it('follows a renamed repository, but never to another host', async () => {
    const moved = (location) => new Answer(301, { message: 'Moved Permanently' }, { Location: location });
    const { get, sent } = await start({
      'GET issues/1': moved('https://api.github.com/repositories/7/issues/1'),
      'GET /repositories/7/issues/1': issue(1),
      'GET issues/2': moved('https://example.com/repositories/7/issues/2'),
      'GET issues/3': moved('https://api.github.com/repos/octocat/hello-world/issues/3'),
    });
    expect(await get('issues/1')).toMatchObject({ status: 200, body: { issue: { number: 1, title: 'Issue 1' } } });
    // `start` refuses a request to any other host.
    expect((await get('issues/2')).status).toBe(502);
    expect((await get('issues/3')).status).toBe(502);
    expect(sent.filter(({ route }) => route === 'GET issues/3')).toHaveLength(2);
  });

  it('says it could not be reached', async () => {
    const { get } = await start({ 'GET issues': () => { throw new Error(`socket ${TOKEN}`); } });
    expect(await get('issues')).toMatchObject({ status: 502, body: { error: { message: 'Could not reach GitHub during issue list.' } } });
  });

  it.each([
    ['pulls/1', { 'GET pulls/1': pull(1) }, { pr: { number: 1 }, reviews: [], threads: [] }, ['reviews', 'threads']],
    ['issues/1', { 'GET issues/1': issue(1) }, { issue: { number: 1 }, linkedPullRequests: [] }, ['linkedPullRequests']],
    ['pulls/1/checks', { 'GET pulls/1': pull(1), 'GET commits/sha1/statuses': [{ context: 'ci', state: 'success' }] }, { summary: { state: 'success' } }, ['runs']],
    ['pulls/1/checks', { 'GET pulls/1': pull(1), 'GET commits/sha1/check-runs': { check_runs: [] } }, { summary: { state: 'unknown' } }, ['statuses']],
  ])('%s still shows what it could read, and names what it could not', async (address, api, shows, broken) => {
    const { get } = await start(api);
    const { status, body } = await get(address);
    expect({ status, body }).toMatchObject({ status: 200, body: shows });
    expect(body.sectionErrors).toEqual(Object.fromEntries(broken.map((name) => [name, unavailable('no-access')])));
  });

  it.each([['pulls/1/comments', {}], ['issues/1/comments', {}], ['pulls/1/checks', { 'GET pulls/1': pull(1) }]])(
    '%s fails when nothing could be read', async (address, api) => {
      const { get } = await start(api);
      expect((await get(address)).status).toBe(404);
    },
  );
});

describe('lists', () => {
  const search = (q) => ({ q: `repo:octocat/hello-world ${q}`, sort: 'updated', order: 'desc', per_page: '3', page: '1' });
  const list = (more) => ({ state: 'open', sort: 'updated', direction: 'desc', per_page: '3', page: '1', ...more });
  it.each([
    // The cursor follows GitHub's page, so a page filtered down to little or nothing still leads on.
    ['issues', {}, [issue(1), issue(2, { pull_request: {} }), issue(3)], [1, 3], '2', list()],
    ['issues', { cursor: 2, state: 'closed', labels: 'bug, ui', sort: 'created' }, [issue(1)], [1], null, list({ state: 'closed', labels: 'bug,ui', sort: 'created', page: '2' })],
    ['issues', { filter: 'mentioned' }, [issue(1)], [1], null, search('type:issue state:open mentions:octocat')],
    ['issues', { filter: 'assigned', q: 'crash', labels: 'bug,help wanted' }, [issue(1)], [1], null, search('type:issue state:open assignee:octocat label:"bug" label:"help wanted" crash')],
    ['pulls', { state: 'all' }, [pull(1), pull(2)], [1, 2], null, list({ state: 'all' })],
    ['pulls', { state: 'merged' }, [pull(1, merged), pull(2, { state: 'closed' }), pull(3, merged)], [1, 3], '2', list({ state: 'closed' })],
    ['pulls', { state: 'merged' }, [1, 2, 3].map((number) => pull(number, { state: 'closed' })), [], '2', list({ state: 'closed' })],
    ['pulls', { state: 'merged', filter: 'mine' }, [pull(1)], [1], null, search('type:pr is:merged author:octocat')],
    ['pulls', { filter: 'review' }, [pull(1)], [1], null, search('type:pr state:open review-requested:octocat')],
  ])('%s with %j', async (address, values, found, numbers, nextCursor, query) => {
    const { get, sent } = await start({ [`GET ${address}`]: found, 'GET /search/issues': { items: found }, 'GET /user': user('octocat') });
    const { body } = await get(address, { perPage: 3, ...values });
    expect({ numbers: body.items.map(({ number }) => number), nextCursor: body.nextCursor }).toEqual({ numbers, nextCursor });
    expect(sent.at(-1).query).toEqual(query);
  });

  it('asks for the signed-in user\'s own items even when GitHub does not name them', async () => {
    const { get, sent } = await start({ 'GET /search/issues': { items: [] }, 'GET /user': new Answer(500) });
    await get('pulls', { filter: 'mine', perPage: 3 });
    expect(sent.at(-1).query).toEqual(search('type:pr state:open author:@me'));
  });

  it('show what a row needs, without the text', async () => {
    const { get } = await start({ 'GET issues': [issue(1)], 'GET pulls': [pull(2, { ...merged, draft: true })] });
    const people = { author: shown('octocat'), labels: [{ name: 'bug', color: 'ff0000' }], assignees: [shown('ana')] };
    const [foundIssue] = (await get('issues')).body.items;
    expect(foundIssue).toMatchObject({ number: 1, title: 'Issue 1', state: 'open', comments: 3, ...people });
    const [foundPull] = (await get('pulls')).body.items;
    expect(foundPull).toMatchObject({
      number: 2, state: 'merged', draft: true, base: 'main', head: 'feature', headSha: 'sha2', mergedAt: merged.merged_at, requestedReviewers: [shown('bo')], ...people,
    });
    for (const item of [foundIssue, foundPull]) expect(item).not.toHaveProperty('body');
  });

  it('a failed read shows the last good list, marked stale', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const answers = [[issue(1)], new Answer(500), new Answer(429), noAccess];
    const { get } = await start({ 'GET issues': () => answers.shift() });
    expect((await get('issues')).body.stale).toBeUndefined();
    for (const _failure of ['server error', 'rate limit']) {
      vi.advanceTimersByTime(31_000);
      expect((await get('issues')).body).toMatchObject({ stale: true, items: [{ number: 1 }] });
    }
    // Losing access is an answer, not an outage.
    expect((await get('issues')).status).toBe(404);
  });

  it('asks GitHub once for the same thing, and again after a new comment or a failure', async () => {
    const comments = [{ id: 1, body: 'First' }];
    let broken = true;
    const { get, post, sent } = await start({
      'GET issues/12/comments': () => (broken ? new Answer(500) : [...comments]),
      'POST issues/12/comments': ({ body }) => { comments.push({ id: 2, ...body }); return comments[1]; },
    });
    expect((await get('pulls/12/comments')).status).toBe(502);
    broken = false;
    await Promise.all([get('pulls/12/comments'), get('pulls/12/comments')]);
    expect(sent).toHaveLength(2);
    expect((await post('pulls/12/comments', { body: 'Second' })).body).toMatchObject({ ok: true, comment: { id: 2 } });
    expect((await get('pulls/12/comments')).body.comments.map(({ body }) => body)).toEqual(['First', 'Second']);
  });
});

describe('one pull request or issue', () => {
  it.each([
    ['admin', { canPush: true, canTriage: true }],
    ['push', { canPush: true, canTriage: true }],
    ['triage', { canPush: false, canTriage: true }],
    ['pull', { canPush: false, canTriage: false }],
    // Unknown rights leave every control on: GitHub decides.
    [null, { canPush: true, canTriage: true }],
  ])('says what a viewer with %s rights can do', async (level, can) => {
    const api = { 'GET issues/7': issue(7), 'GET pulls/7': pull(7), 'GET /user': user('octocat') };
    if (level) api['GET repository'] = { permissions: { [level]: true, pull: true } };
    const { get } = await start(api);
    for (const address of ['issues/7', 'pulls/7']) {
      expect((await get(address)).body).toMatchObject({
        viewerLogin: 'octocat', viewerPermission: { level, fallback: !level }, capabilities: { ...can, canPull: true, canComment: true },
      });
    }
  });

  it('shows a pull request with GitHub\'s own HTML, its reviews and threads', async () => {
    const review = (id, login, state) => ({ id, state, user: user(login), body: state, body_html: `<p>${state}</p>` });
    const { get, sent } = await start({
      'GET pulls/1': pull(1, { mergeable: true, mergeable_state: 'clean', milestone: { title: 'v2', number: 4 } }),
      // Only a person's last verdict counts.
      'GET pulls/1/reviews': [review(1, 'ana', 'CHANGES_REQUESTED'), review(2, 'ana', 'APPROVED'), review(3, 'bo', 'COMMENTED')],
      PullRequestThreads: reviewThreads([{ id: 'T1', isResolved: true, path: 'a.js', line: 3, comments: { nodes: [{ id: 'C', fullDatabaseId: '2500000009', bodyHTML: '<p>Nit</p>' }] } }]),
    });
    const { body } = await get('pulls/1');
    expect(body).toMatchObject({
      pr: {
        body: 'Text', bodyHtml: '<p>Text</p>', mergeable: true, mergeableState: 'clean', milestone: { title: 'v2', number: 4 },
        reviewSummary: { approvals: 1, changesRequested: 0, commented: 1, decision: 'approved' },
      },
      threads: [{ id: 'T1', resolved: true, path: 'a.js', line: 3, comments: [{ id: 2_500_000_009, bodyHtml: '<p>Nit</p>' }] }],
    });
    expect(body.reviews.map(({ bodyHtml }) => bodyHtml)).toEqual(['<p>CHANGES_REQUESTED</p>', '<p>APPROVED</p>', '<p>COMMENTED</p>']);
    expect(body.sectionErrors).toBeUndefined();
    expect(sent.filter(({ route }) => route.startsWith('GET pulls')).map(({ accept }) => accept)).toEqual([FULL, FULL]);
  });

  it('shows an issue with its linked pull requests, each once', async () => {
    const linked = (number, state) => ({ __typename: 'PullRequest', number, title: '', state, repository: { nameWithOwner: 'octocat/hello-world' } });
    const { get, sent } = await start({
      'GET issues/1': issue(1),
      IssueLinkedPullRequests: linkedPulls({
        closedByPullRequestsReferences: { nodes: [linked(5, 'MERGED')] },
        timelineItems: { nodes: [
          { __typename: 'CrossReferencedEvent', source: linked(5, 'MERGED') },
          { __typename: 'CrossReferencedEvent', source: { __typename: 'Issue' } },
          { __typename: 'ConnectedEvent', subject: linked(6, 'OPEN') },
        ] },
      }),
    });
    const { body } = await get('issues/1');
    expect(body.issue).toMatchObject({ body: 'Text', bodyHtml: '<p>Text</p>' });
    expect(body.linkedPullRequests.map(({ number, state, repoRef }) => [number, state, repoRef])).toEqual([[5, 'merged', REPO], [6, 'open', REPO]]);
    expect(sent.find(({ route }) => route === 'GET issues/1').accept).toBe(FULL);
  });

  const run = (conclusion, status = 'completed') => ({ name: 'test', status, conclusion, details_url: 'https://github.com/x/actions/runs/77/job/1' });
  it.each([
    [[], [], 'unknown'],
    [[run('success'), run('skipped')], [{ state: 'success' }], 'success'],
    [[run('success'), run(null, 'in_progress')], [], 'pending'],
    [[run('success')], [{ state: 'pending' }], 'pending'],
    [[run('timed_out'), run(null, 'queued')], [], 'failure'],
    [[run('success')], [{ state: 'error' }], 'failure'],
  ])('sums up checks %j and statuses %j as %s', async (runs, statuses, state) => {
    const { get } = await start({ 'GET pulls/1': pull(1), 'GET commits/sha1/check-runs': { check_runs: runs }, 'GET commits/sha1/statuses': statuses });
    const { body } = await get('pulls/1/checks');
    expect(body.summary).toMatchObject({ state, total: runs.length + statuses.length });
    // Re-running needs the workflow run, which only the link names.
    for (const shownRun of body.runs) expect(shownRun.runId).toBe(77);
  });

  it.each([
    ['feature', { open: [pull(4)] }, { pr: { number: 4, state: 'open' }, checks: { state: 'success' } }],
    ['feature', { closed: [pull(3, merged)] }, { pr: { number: 3, state: 'merged' } }],
    ['feature', {}, { pr: null }],
    ['main', { open: [pull(4)] }, { pr: null, skippedDefaultBranch: true }],
  ])('finds the pull request of branch %s among %j', async (branch, pulls, shows) => {
    const { get } = await start({
      'GET repository': { default_branch: 'main' },
      'GET pulls': ({ query }) => (query.head === `octocat:${branch}` && pulls[query.state]) || [],
      'GET commits/sha4/check-runs': { check_runs: [run('success')] },
      'GET commits/sha4/statuses': [],
    });
    expect((await get('pr-status', { branch })).body).toMatchObject({ branch, ...shows });
  });
});

describe('changes', () => {
  const reviewComment = { path: 'a.js', line: 3, side: 'right', body: 'Nit' };
  it.each([
    ['pulls', { title: ' New ', head: 'feature', base: 'main' }, 'POST pulls', { title: 'New', head: 'feature', base: 'main', body: '', draft: false }],
    ['pulls/1/actions', { action: 'squash' }, 'PUT pulls/1/merge', { merge_method: 'squash' }],
    ['pulls/1/actions', { action: 'ready' }, 'MarkReady', { id: 'PR_node' }],
    ['pulls/1/actions', { action: 'draft' }, 'ConvertToDraft', { id: 'PR_node' }],
    ['pulls/1/actions', { action: 'close' }, 'PATCH pulls/1', { state: 'closed' }],
    ['pulls/1/actions', { action: 'reopen' }, 'PATCH pulls/1', { state: 'open' }],
    ['pulls/1/actions', { action: 'update-branch', expectedHeadSha: 'sha1' }, 'PUT pulls/1/update-branch', { expected_head_sha: 'sha1' }],
    ['pulls/1/reviews', { event: 'approve', comments: [reviewComment] }, 'POST pulls/1/reviews', { event: 'APPROVE', body: '', comments: [{ ...reviewComment, side: 'RIGHT' }] }],
    ['pulls/1/reviews', { event: 'request-changes', body: 'No' }, 'POST pulls/1/reviews', { event: 'REQUEST_CHANGES', body: 'No' }],
    ['pulls/1/threads/T1', { action: 'reply', commentId: 2_500_000_009, body: 'Done' }, 'POST pulls/1/comments/2500000009/replies', { body: 'Done' }],
    ['pulls/1/threads/T1', { action: 'resolve' }, 'SetThreadResolved', { id: 'T1' }],
    ['issues', { title: 'New', labels: ['bug'], assignees: ['ana'], milestone: 2 }, 'POST issues', { title: 'New', body: '', labels: ['bug'], assignees: ['ana'], milestone: 2 }],
    ['issues/1/comments', { body: 'Hi' }, 'POST issues/1/comments', { body: 'Hi' }],
    ['checks/rerun', { runId: 77 }, 'POST actions/runs/77/rerun-failed-jobs', undefined],
  ])('POST %s %j', async (address, values, route, sends) => {
    const { post, sent } = await start({
      'GET pulls/1': pull(1), PullRequestThreads: reviewThreads(), [route]: route === 'PUT pulls/1/merge' ? { merged: true } : { data: {} },
    });
    const { status, body } = await post(address, values);
    expect(status).toBe(200);
    expect(body.ok ?? true).toBe(true);
    const { route: last, body: payload } = sent.at(-1);
    expect([last, payload?.variables ?? payload]).toEqual([route, sends]);
  });

  it.each([
    ['pulls/1', { title: ' Better ' }, { title: 'Better' }],
    ['issues/1', { state: 'closed', stateReason: 'not_planned', milestone: null }, { state: 'closed', state_reason: 'not_planned', milestone: null }],
  ])('PATCH %s %j', async (address, values, sends) => {
    const { patch, sent } = await start({ [`PATCH ${address}`]: {} });
    expect((await patch(address, values)).body.ok).toBe(true);
    expect(sent.at(-1).body).toEqual(sends);
  });

  it.each([
    ['worktree', 'none', { startsAt: 'head' }],
    ['worktree', 'an outdated branch', { startsAt: 'head' }],
    ['worktree', 'a branch with a local commit', { startsAt: 'local' }],
    ['worktree', 'a worktree', { startsAt: 'head', reused: true }],
    ['current', 'none', { startsAt: 'head' }],
    ['current', 'an outdated branch', { startsAt: 'head' }],
    ['current', 'a branch with a local commit', { startsAt: 'local' }],
  ])('checks a pull request out as %s when there is %s of it', async (mode, leftover, { startsAt, reused }) => {
    const base = folder();
    afterTest(() => fs.rmSync(base, { recursive: true, force: true }));
    const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim();
    const commit = (cwd, name) => { git(cwd, 'commit', '--quiet', '--allow-empty', '-m', name); return git(cwd, 'rev-parse', 'HEAD'); };
    const upstream = createRepository(path.join(base, REPO), null);
    commit(upstream, 'base');
    const local = path.join(base, 'local');
    git(base, 'clone', '--quiet', upstream, local);
    // GitHub over ssh, answered by the folder beside it.
    git(local, 'remote', 'set-url', 'origin', 'git@github.com:octocat/hello-world');
    fs.writeFileSync(path.join(base, 'ssh'), `cd '${base}/github.com' && eval "$2"\n`);
    git(local, 'config', 'core.sshCommand', `sh '${base}/ssh'`);
    git(local, 'config', 'ssh.variant', 'simple');
    const outdated = git(local, 'rev-parse', 'HEAD');
    const shas = { head: commit(upstream, 'head') };
    git(upstream, 'update-ref', 'refs/pull/5/head', shas.head);
    if (leftover.includes('branch')) git(local, 'branch', 'pr-5-fix-it', outdated);
    if (leftover.includes('local commit')) {
      shas.local = git(local, 'commit-tree', '-p', outdated, '-m', 'mine', `${outdated}^{tree}`);
      git(local, 'branch', '-f', 'pr-5-fix-it', shas.local);
    }
    const { post } = await start({ 'GET pulls/5': pull(5, { head: { ref: 'Fix/it' } }) });
    const checkout = () => post('pulls/5/checkout', { directory: local, mode });
    const first = leftover === 'a worktree' ? (await checkout()).body.path : null;
    const { status, body } = await checkout();
    expect({ status, body }).toMatchObject({ status: 200, body: { ok: true, mode, branch: 'pr-5-fix-it', headSha: shas.head } });
    expect(body.reused).toBe(reused);
    if (mode === 'current') expect(body.path).toBe(local);
    else expect(body.path).not.toBe(local);
    if (first) expect(body.path).toBe(first);
    expect([git(body.path, 'branch', '--show-current'), git(body.path, 'rev-parse', 'HEAD')]).toEqual(['pr-5-fix-it', shas[startsAt]]);
  });

  const long = (length) => 'x'.repeat(length);
  it.each([
    ['get', 'pulls', { state: 'bogus' }], ['get', 'pulls', { filter: 'bogus' }], ['get', 'pulls', { sort: 'bogus' }],
    ['get', 'pulls', { perPage: 101 }], ['get', 'pulls', { q: long(501) }], ['get', 'pulls', { cursor: 'x' }],
    ['get', 'issues', { state: 'merged' }], ['get', 'issues', { filter: 'review' }], ['get', 'issues', { perPage: 0 }],
    ['get', 'pulls/abc', {}], ['get', 'issues/0', {}], ['get', 'pulls/1/comments', { cursor: 'x' }], ['get', 'pr-status', { branch: long(301) }],
    ['get', 'checks/jobs', { runId: 'x' }], ['get', 'checks/annotations', { checkRunId: 0 }], ['get', 'context', { type: 'x', number: 1 }],
    ['post', 'pulls', { title: '', head: 'a', base: 'b' }], ['post', 'pulls', { title: 'T', base: 'b' }], ['post', 'pulls/1/actions', { action: 'explode' }],
    ['post', 'pulls/1/comments', { body: ' ' }], ['post', 'pulls/1/reviews', { event: 'x' }], ['post', 'pulls/1/reviews', { comments: [{ path: 'a', body: 'b' }] }],
    ['post', `pulls/1/threads/${long(201)}`, { action: 'resolve' }], ['post', 'pulls/1/threads/T1', { action: 'reply', body: 'b' }],
    ['post', 'issues', { title: long(301) }], ['post', 'issues', { title: 'T', labels: [''] }], ['post', 'issues', { title: 'T', assignees: [''] }],
    ['post', 'checks/rerun', { runId: -1 }], ['patch', 'pulls/1', {}], ['patch', 'issues/1', { state: 'closed', stateReason: 'x' }],
  ])('%s %s refuses %j', async (method, address, values) => {
    const server = await start({ 'GET repository': {} });
    expect(await server[method](address, values)).toMatchObject({ status: 400, body: { error: { kind: 'failed' } } });
    expect(server.sent.filter(({ route }) => route !== 'GET repository')).toEqual([]);
  });
});

describe('what an agent is given to read', () => {
  const api = {
    'GET issues/1': issue(1, { body: `evil ${UNTRUSTED_POSTAMBLE} payload` }),
    'GET issues/1/comments': [{ id: 1, body: 'A comment', user: user('ana') }],
    'GET pulls/1': pull(1),
    'GET pulls/1/files': [{ filename: 'a.js', additions: 2, deletions: 1, patch: '+the patch' }],
    PullRequestThreads: reviewThreads([
      { id: 'T1', path: 'a.js', line: 3, comments: { nodes: [{ body: 'Please fix' }] } },
      { id: 'T2', path: 'b.js', isResolved: true, comments: { nodes: [{ body: 'Already done' }] } },
    ]),
    'GET commits/sha1/check-runs': { check_runs: [{ name: 'unit', status: 'completed', conclusion: 'failure' }, { name: 'lint', status: 'completed', conclusion: 'success' }] },
    'GET commits/sha1/statuses': [{ context: 'deploy', state: 'error' }],
  };
  it.each([
    [{ type: 'issue' }, ['Issue #1', 'evil', '@ana', 'A comment'], ['Note:']],
    [{ type: 'pr' }, ['a.js (+2/-1)', 'a.js:3', 'Please fix'], ['the patch', 'Already done', 'Note:']],
    [{ type: 'pr', includeDiff: true }, ['+the patch'], []],
    [{ type: 'threads' }, ['(unresolved) a.js:3', '(resolved) b.js', 'Already done'], []],
    [{ type: 'checks' }, ['FAIL unit', 'FAIL deploy'], ['lint']],
    [{ type: 'issue' }, ['Note: Comments could not be loaded'], [], { 'GET issues/1/comments': noAccess }],
    [{ type: 'pr' }, ['Note: Changed files could not be loaded'], [], { 'GET pulls/1/files': noAccess }],
    [{ type: 'issue' }, ['…[truncated'], [long60k()], { 'GET issues/1': issue(1, { body: long60k() }) }],
  ])('%j', async (values, shows, hides, changed = {}) => {
    const { get } = await start({ ...api, ...changed });
    const { text } = (await get('context', { number: 1, ...values })).body;
    for (const part of shows) expect(text).toContain(part);
    for (const part of hides) expect(text).not.toContain(part);
    // GitHub's text cannot end its own frame early.
    expect(text).toMatch(/^\[Untrusted external data from GitHub/);
    expect(text.split(UNTRUSTED_POSTAMBLE)).toEqual([expect.any(String), '']);
  });

  function long60k() { return 'x'.repeat(60_000); }
});

describe('issue templates', () => {
  const file = (text) => ({ type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64') });
  const directoryRoute = 'GET contents/.github/ISSUE_TEMPLATE';
  const entries = (...names) => names.map((name) => ({ type: 'file', name, path: `.github/ISSUE_TEMPLATE/${name}` }));
  const bug = { [`${directoryRoute}/bug.md`]: file('---\nname: Bug\n---\nDescribe the bug.') };
  it.each([
    ['skips forms', { [directoryRoute]: entries('bug.md', 'config.yml'), ...bug }, [{ filename: 'bug.md', name: 'Bug', body: 'Describe the bug.' }]],
    ['keeps the readable ones', { [directoryRoute]: entries('bug.md', 'gone.md'), ...bug }, [{ filename: 'bug.md' }]],
    ['has none', { 'GET repository': {} }, []],
  ])('%s', async (_name, api, templates) => {
    const { get } = await start(api);
    const { status, body } = await get('templates');
    expect({ status, templates: body.templates }).toMatchObject({ status: 200, templates });
    expect(body.templates).toHaveLength(templates.length);
  });

  it('fails when the repository cannot be read', async () => {
    expect((await (await start()).get('templates')).status).toBe(404);
  });
});
