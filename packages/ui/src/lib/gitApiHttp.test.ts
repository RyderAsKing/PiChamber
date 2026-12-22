import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { pass } from '@/test-kit/clock';
import { deferred, setGlobal, settle } from '@/test-kit/page';
import { gitApiHttp as git, resetGitHttpCachesForRuntimeSwitch } from './gitApiHttp';

const SECOND = 1_000;

/** The server: every request it got as `METHOD path?query`, with its body, and what it answers next. */
let asked: unknown[][] = [];
let answer: { status?: number; body: unknown } = { body: {} };
let gate: ReturnType<typeof deferred<void>> | null = null;
const usualFetch = globalThis.fetch;
beforeEach(() => {
  resetGitHttpCachesForRuntimeSwitch();
  [asked, answer, gate] = [[], { body: {} }, null];
  setGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
    asked.push([`${init.method ?? 'GET'} ${url.pathname.replace('/api/git/', '')}${decodeURIComponent(url.search)}`, ...(init.body ? [JSON.parse(String(init.body))] : [])]);
    const { status, body } = answer;
    await gate?.promise;
    return typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status });
  });
});
afterEach(() => { setGlobal('fetch', usualFetch); });

const requests = () => asked.map(([request]) => request);
const status = () => git.getGitStatus('/repo');

test.each<[string, () => Promise<unknown>, ...unknown[]]>([
  ['status', () => status(), 'GET status?directory=/repo'],
  ['light status', () => git.getGitStatus('/repo', { mode: 'light' }), 'GET status?mode=light&directory=/repo'],
  ['diff', () => git.getGitDiff('/repo', { path: 'a b.ts' }), 'GET diff?path=a+b.ts&source=unstaged&directory=/repo'],
  ['staged diff', () => git.getGitDiff('/repo', { path: 'a.ts', staged: true, contextLines: 3 }), 'GET diff?path=a.ts&source=staged&staged=true&context=3&directory=/repo'],
  ['diff against HEAD', () => git.getGitDiff('/repo', { path: 'a.ts', source: 'head' }), 'GET diff?path=a.ts&source=head&directory=/repo'],
  ['file diff', () => git.getGitFileDiff('/repo', { path: 'a.ts', staged: true }), 'GET file-diff?path=a.ts&staged=true&directory=/repo'],
  ['range diff', () => git.getGitRangeDiff('/repo', { base: 'main', head: 'HEAD', path: '' }), 'GET range-diff?base=main&head=HEAD&directory=/repo'],
  ['branches', () => git.getGitBranches('/repo'), 'GET branches?directory=/repo'],
  ['log', () => git.getGitLog('/repo'), 'GET log?directory=/repo'],
  ['log query', () => git.getGitLog('/repo', { maxCount: 5, from: 'main', to: 'HEAD', file: 'a.ts', all: true }), 'GET log?maxCount=5&from=main&to=HEAD&file=a.ts&all=true&directory=/repo'],
  ['commit files', () => git.getCommitFiles('/repo', 'abc'), 'GET commit-files?hash=abc&directory=/repo'],
  ['commit file diff', () => git.getCommitFileDiff('/repo', 'abc', 'a.png', true), 'GET commit-file-diff?hash=abc&path=a.png&binary=true&directory=/repo'],
  ['remotes', () => git.getRemotes('/repo'), 'GET remotes?directory=/repo'],
  ['conflicts', () => git.getConflictDetails('/repo'), 'GET conflict-details?directory=/repo'],
  ['stashes', () => git.listGitStashes('/repo'), 'GET stashes?directory=/repo'],
  ['worktree start', () => git.getGitWorktreeBootstrapStatus('/repo'), 'GET worktrees/bootstrap-status?directory=/repo'],
  ['revert file', () => git.revertGitFile('/repo', 'a.ts', { scope: 'working' }), 'POST revert?directory=/repo', { path: 'a.ts', scope: 'working' }],
  ['stage one', () => git.stageGitFile('/repo', 'a.ts'), 'POST stage?directory=/repo', { paths: ['a.ts'] }],
  ['stage many', () => git.stageGitFiles('/repo', [' a.ts ', '', 'b.ts']), 'POST stage?directory=/repo', { paths: ['a.ts', 'b.ts'] }],
  ['unstage one', () => git.unstageGitFile('/repo', 'a.ts'), 'POST unstage?directory=/repo', { paths: ['a.ts'] }],
  ['unstage many', () => git.unstageGitFiles('/repo', ['a.ts']), 'POST unstage?directory=/repo', { paths: ['a.ts'] }],
  ['commit', () => git.createGitCommit('/repo', 'Fix', { files: ['a.ts'] }), 'POST commit?directory=/repo', { message: 'Fix', addAll: false, files: ['a.ts'] }],
  ['push', () => git.gitPush('/repo', { remote: 'origin' }), 'POST push?directory=/repo', { remote: 'origin' }],
  ['pull', () => git.gitPull('/repo'), 'POST pull?directory=/repo', {}],
  ['fetch', () => git.gitFetch('/repo'), 'POST fetch?directory=/repo', {}],
  ['checkout', () => git.checkoutBranch('/repo', 'dev', { expectedCurrent: 'main', localOnly: true }), 'POST checkout?directory=/repo', { branch: 'dev', expectedCurrent: 'main', localOnly: true }],
  ['new branch', () => git.createBranch('/repo', 'dev', 'main'), 'POST branches?directory=/repo', { name: 'dev', startPoint: 'main' }],
  ['rename branch', () => git.renameBranch('/repo', 'a', 'b'), 'PUT branches/rename?directory=/repo', { oldName: 'a', newName: 'b' }],
  ['checkout commit', () => git.checkoutCommit('/repo', 'abc'), 'POST checkout-commit?directory=/repo', { hash: 'abc' }],
  ['cherry-pick', () => git.cherryPick('/repo', 'abc'), 'POST cherry-pick?directory=/repo', { hash: 'abc' }],
  ['revert commit', () => git.revertCommit('/repo', 'abc'), 'POST revert-commit?directory=/repo', { hash: 'abc' }],
  ['reset', () => git.resetToCommit('/repo', 'abc', 'hard', true), 'POST reset-to-commit?directory=/repo', { hash: 'abc', mode: 'hard', force: true }],
  ['merge', () => git.merge('/repo', { branch: 'dev' }), 'POST merge?directory=/repo', { branch: 'dev' }],
  ['abort merge', () => git.abortMerge('/repo'), 'POST merge/abort?directory=/repo'],
  ['continue merge', () => git.continueMerge('/repo'), 'POST merge/continue?directory=/repo'],
  ['rebase', () => git.rebase('/repo', { onto: 'main' }), 'POST rebase?directory=/repo', { onto: 'main' }],
  ['abort rebase', () => git.abortRebase('/repo'), 'POST rebase/abort?directory=/repo'],
  ['continue rebase', () => git.continueRebase('/repo'), 'POST rebase/continue?directory=/repo'],
  ['stash sizes', () => git.countGitStashFiles('/repo', ['stash@{0}']), 'POST stashes/file-counts?directory=/repo', { refs: ['stash@{0}'] }],
  ['stash', () => git.stashGitChanges('/repo'), 'POST stash?directory=/repo', {}],
  ['stash with a message', () => git.stash('/repo', { message: 'wip' }), 'POST stash?directory=/repo', { message: 'wip' }],
  ['apply stash', () => git.applyGitStash('/repo', { ref: 'stash@{1}' }), 'POST stash/apply?directory=/repo', { ref: 'stash@{1}' }],
  ['pop stash', () => git.popGitStash('/repo', { ref: 'stash@{1}' }), 'POST stash/pop?directory=/repo', { ref: 'stash@{1}' }],
  ['pop last stash', () => git.stashPop('/repo'), 'POST stash/pop?directory=/repo', { ref: 'stash@{0}' }],
  ['drop stash', () => git.dropGitStash('/repo', { ref: 'stash@{1}' }), 'POST stash/drop?directory=/repo', { ref: 'stash@{1}' }],
  ['check worktree', () => git.validateGitWorktree('/repo', { mode: 'new', startRef: 'main' }), 'POST worktrees/validate?directory=/repo', { mode: 'new', startRef: 'main' }],
  ['new worktree', () => git.createGitWorktree('/repo', { mode: 'new', startRef: 'main' }), 'POST worktrees?directory=/repo', { mode: 'new', startRef: 'main' }],
  ['remove worktree', () => git.deleteGitWorktree('/repo', { directory: '/tree' }), 'DELETE worktrees?directory=/repo', { directory: '/tree' }],
])('%s', async (_name, call, ...expected) => {
  await call();
  expect(asked).toEqual([expected]);
});

test('staging nothing asks nothing', async () => {
  await expect(git.stageGitFiles('/repo', [' '])).rejects.toThrow('path is required to stage git changes');
  await expect(git.unstageGitFiles('/repo', [])).rejects.toThrow('path is required to unstage git changes');
  expect(asked).toEqual([]);
});

test.each([
  [{ error: 'Branch changed', code: 'BRANCH_CHANGED', currentBranch: 'dev' }, { message: 'Branch changed', code: 'BRANCH_CHANGED', currentBranch: 'dev' }],
  [{ error: 'Detached', currentBranch: null }, { message: 'Detached', currentBranch: null }],
  [{ error: '' }, { message: 'Failed to checkout branch' }],
  ['<html>', { message: 'Failed to checkout branch' }],
])('a refusal of %j says why', async (body, expected) => {
  answer = { status: 409, body };
  const error = await git.checkoutBranch('/repo', 'dev').then(() => null, (reason: Error) => reason);
  expect({ message: error?.message, ...error }).toEqual(expected);
});

describe('answers', () => {
  const isRepository = (value: boolean) => ({ body: { isGitRepository: value } });
  test.each<[string, () => Promise<unknown>, { body: unknown }, number]>([
    ['the status', status, { body: {} }, 1.2 * SECOND],
    ['the light status', () => git.getGitStatus('/repo', { mode: 'light' }), { body: {} }, 1.2 * SECOND],
    ['a repository', () => git.checkIsGitRepository('/repo'), isRepository(true), 300 * SECOND],
    ['a plain folder', () => git.checkIsGitRepository('/repo'), isRepository(false), 30 * SECOND],
    ['worktrees', () => git.listGitWorktrees('/repo'), { body: { worktrees: [] } }, 10 * SECOND],
  ])('about %s are shared, and asked for again once old or after a failure', async (_name, read, body, kept) => {
    answer = { status: 500, body: {} };
    await expect(read()).rejects.toThrow('Failed to');
    answer = body;
    const [first, second] = await Promise.all([read(), read()]);
    expect(first).toEqual(second);
    expect(asked).toHaveLength(2);
    await pass(kept - 1);
    await read();
    expect(asked).toHaveLength(2);
    await pass(1);
    await read();
    expect(asked).toHaveLength(3);
    resetGitHttpCachesForRuntimeSwitch();
    await read();
    expect(asked).toHaveLength(4);
  });

  test('about worktrees that are not a list are an error, not an empty list', async () => {
    await expect(git.listGitWorktrees('/repo')).rejects.toThrow('Git worktree response is invalid');
  });

  test('from before a change are not reused, even one that failed or was still running', async () => {
    for (const read of [status, () => git.getGitStatus('/repo', { mode: 'light' })]) {
      asked = [];
      await read();
      answer = { status: 500, body: {} };
      await expect(git.gitPull('/repo')).rejects.toThrow('Failed to pull');
      answer = { body: {} };
      gate = deferred();
      const open = gate;
      let slow: Promise<unknown> | undefined;
      await settle(() => { slow = read(); });
      gate = null;
      await git.stageGitFile('/repo', 'a.ts');
      await read();
      await settle(() => open.resolve());
      await slow;
      await read();
      expect(requests().filter((request) => String(request).startsWith('GET'))).toHaveLength(3);
    }
  });

  test('about both folders of a worktree are dropped when it comes or goes', async () => {
    const read = async () => {
      asked = [];
      answer = { body: { worktrees: [], isGitRepository: true } };
      for (const directory of ['/repo', '/tree', '/other']) {
        await git.checkIsGitRepository(directory);
        await git.listGitWorktrees(directory);
        await git.getGitStatus(directory);
      }
      return requests();
    };
    expect(await read()).toHaveLength(9);
    await git.deleteGitWorktree('/repo', { directory: '/tree' });
    expect(await read()).toEqual(['/repo', '/tree'].flatMap((directory) => ['check', 'worktrees', 'status'].map((path) => `GET ${path}?directory=${directory}`)));
    await git.createGitWorktree('/repo', { mode: 'new', startRef: 'main' });
    expect(await read()).toHaveLength(3);
  });
});
