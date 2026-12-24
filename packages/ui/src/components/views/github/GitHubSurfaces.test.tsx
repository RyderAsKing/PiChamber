import { mount, settle, wholePage } from '@/test-kit/page';
import { beforeEach, expect, mock, test } from 'bun:test';
import React, { type ComponentProps } from 'react';
import type { PierreDiffViewer } from '../PierreDiffViewer';
import { GitHubAPIError, type GitHubAPI, type GitHubIssue, type GitHubIssueComment, type GitHubPullRequestDetail, type GitHubReviewThread } from '@/lib/api/types';
import { getDefaultTheme } from '@/lib/theme/themes';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useGitHubPendingReviewStore } from '@/stores/github/useGitHubPendingReviewStore';
import { useGitHubIssuesStore } from '@/stores/useGitHubIssuesStore';
import { useGitHubPullRequestsStore } from '@/stores/useGitHubPullRequestsStore';
import { useGitHubScopeStore } from '@/stores/useGitHubScopeStore';
import { useGitHubStatusStore } from '@/stores/useGitHubStatusStore';
import { useInputStore } from '@/sync/input-store';
import { useSessionUIStore } from '@/sync/session-ui-store';

let toasts: string[] = [];
const say = (title: string) => { toasts.push(title); };
mock.module('@/components/ui', () => ({ toast: { success: say, error: say, info: say, warning: say } }));
const theme = { currentTheme: getDefaultTheme(false), availableThemes: [], lightThemeId: '', darkThemeId: '' };
mock.module('@/contexts/useThemeSystem', () => ({ useThemeSystem: () => theme, useOptionalThemeSystem: () => null }));
/** The diff as its new lines, what hangs under them, and a button beside line 11. */
const Diff = ({ fileDiff, lineAnnotations, renderAnnotation, enableGutterUtility, onGutterUtilityClick }: ComponentProps<typeof PierreDiffViewer>) => (
  <div>
    <pre>{fileDiff?.additionLines.join('')}</pre>
    {lineAnnotations?.map((annotation) => <div key={`${annotation.side}${annotation.lineNumber}`}>{renderAnnotation?.(annotation)}</div>)}
    {enableGutterUtility ? <button onClick={() => onGutterUtilityClick?.({ start: 10, end: 11, side: 'additions' })}>Comment on 11</button> : null}
  </div>
);
mock.module('../PierreDiffViewer', () => ({ PierreDiffViewer: Diff }));
const Words = ({ content }: { content: string }) => <p>{content}</p>;
mock.module('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: Words, SimpleMarkdownRenderer: Words }));

const { IssuesSurface } = await import('./IssuesSurface');
const { PullRequestsSurface } = await import('./PullRequestsSurface');
const { GitHubLinkPicker } = await import('./agent/GitHubLinkPicker');
const { RuntimeAPIContext } = await import('@/contexts/runtimeAPIContext');

const REPO = 'github.com/acme/web';
const DATE = '2026-01-01T00:00:00Z';
const all = { canPush: true, canTriage: true, canPull: true, canComment: true };

/** GitHub with one repository. Any call named in `down` fails with GitHub's own words. */
class FakeGitHub {
  down = new Set<string>();
  installed = true;
  capabilities = all;
  asked: string[] = [];
  issues: GitHubIssue[] = [this.issue(1, 'Login is slow'), this.issue(2, 'Broken footer')];
  /** Only a search finds these: the list has another page. */
  older: GitHubIssue[] = [this.issue(900, 'Ancient crash')];
  pulls: GitHubPullRequestDetail[] = [{
    number: 5, title: 'Faster login', url: 'https://github.com/acme/web/pull/5', state: 'open', draft: false,
    base: 'main', head: 'faster', body: 'Caches it.', author: { login: 'sam' }, createdAt: DATE, updatedAt: DATE,
    labels: [], assignees: [], requestedReviewers: [], additions: 4, deletions: 1, changedFiles: 1,
    reviewSummary: { approvals: 1, changesRequested: 0, commented: 0, decision: 'approved' },
  }];
  comments: GitHubIssueComment[] = [];
  threads: GitHubReviewThread[] = [];
  reviews: unknown[] = [];

  issue(number: number, title: string): GitHubIssue {
    return { number, title, url: `https://github.com/acme/web/issues/${number}`, state: 'open', author: { login: 'sam' }, body: `About ${title}`, createdAt: DATE, updatedAt: DATE };
  }

  private nextRemark = 1;
  remark = (body: string) => ({ id: this.nextRemark++, body, url: '', author: { login: 'ana' }, createdAt: DATE });

  private detail = () => ({ capabilities: this.capabilities, viewerLogin: 'kim', viewerPermission: { level: 'push', fallback: false } });
  private page = (items: unknown[], more = false) => ({ items, nextCursor: more ? 'next' : null });
  private routes: Record<string, (...args: never[]) => unknown> = {
    status: () => ({ installed: this.installed, version: '2.60', hosts: [{ host: 'github.com', authenticated: true, login: 'kim', scopes: [] }] }),
    scope: () => ({
      topLevel: '/web', branch: 'main', defaultSelection: REPO,
      repositories: [{ kind: 'containing', path: '/web', relativePath: '.', host: 'github.com', owner: 'acme', repo: 'web', remote: 'origin', submodule: false, fork: false }],
    }),
    issuesList: (_dir: string, _repo: string, { state, q }: { state: string; q?: string }) => {
      if (q) return this.page([...this.issues, ...this.older].filter((issue) => issue.title.toLowerCase().includes(q.toLowerCase())));
      return this.page(this.issues.filter((issue) => issue.state === state), state === 'open');
    },
    issueGet: (_dir: string, _repo: string, number: number) => ({ issue: this.issues.find((issue) => issue.number === number) ?? null, linkedPullRequests: [], ...this.detail() }),
    issueComments: () => ({ comments: this.comments, nextCursor: null }),
    issueComment: (_dir: string, _repo: string, _number: number, body: string) => ({ ok: true, comment: this.say(body) }),
    issueUpdate: (_dir: string, _repo: string, number: number, patch: Partial<GitHubIssue>) => {
      this.issues = this.issues.map((issue) => (issue.number === number ? { ...issue, ...patch } : issue));
      return { ok: true, issue: this.issues.find((issue) => issue.number === number) };
    },
    pullsList: (_dir: string, _repo: string, { state }: { state: string }) => this.page(this.pulls.filter((pr) => pr.state === state)),
    pullGet: (_dir: string, _repo: string, number: number) => ({ pr: this.pulls.find((pr) => pr.number === number) ?? null, reviews: [], threads: this.threads, ...this.detail() }),
    pullComments: () => ({ comments: this.comments, nextCursor: null }),
    pullFiles: () => ({
      files: [
        { filename: 'src/login.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@ -10,2 +10,2 @@ login\n keep\n-slow\n+quick' },
        { filename: 'logo.png', status: 'added' },
      ],
      nextCursor: null,
    }),
    pullReview: (_dir: string, _repo: string, _number: number, review: unknown) => { this.reviews.push(review); return { ok: true }; },
    pullThread: (_dir: string, _repo: string, _number: number, id: string, action: { action: string; body?: string }) => {
      this.threads = this.threads.map((thread) => (thread.id !== id ? thread
        : action.body ? { ...thread, comments: [...thread.comments, this.remark(action.body)] }
        : { ...thread, resolved: action.action === 'resolve' }));
      return { ok: true };
    },
    pullChecks: () => ({
      ref: 'faster', statuses: [], summary: { state: 'failure', total: 1, success: 0, failure: 1, pending: 0 },
      runs: [{ id: 7, name: 'unit tests', status: 'completed', conclusion: 'failure', runId: 70 }],
    }),
    checkJobs: () => ({ jobs: [{ id: 7, name: 'unit tests', steps: [{ name: 'bun test', conclusion: 'failure' }] }] }),
    checkAnnotations: () => ({ annotations: [] }),
    checksRerun: () => ({ ok: true }),
    pullAction: (_dir: string, _repo: string, number: number, action: string) => {
      this.asked.push(action);
      this.pulls = this.pulls.map((pr) => (pr.number === number ? { ...pr, state: action === 'close' ? 'closed' : 'merged' } : pr));
      return { ok: true };
    },
    repoMeta: () => ({ labels: [{ name: 'bug' }], assignees: [{ login: 'kim' }] }),
    agentContext: (_dir: string, _repo: string, kind: string, number: number) => ({ text: `everything about ${kind} ${number}` }),
    invalidate: () => ({ ok: true }),
  };

  private say(body: string): GitHubIssueComment {
    this.comments = [...this.comments, { id: this.comments.length + 1, url: '', body, author: { login: 'kim' }, createdAt: DATE }];
    return this.comments.at(-1)!;
  }

  api = Object.fromEntries(Object.entries(this.routes).map(([name, answer]) => [name, async (...args: never[]) => {
    if (this.down.has(name)) throw new GitHubAPIError({ kind: 'failed', message: `${name} is down` }, 502);
    return { fetchedAt: Date.now(), repo: { host: 'github.com', owner: 'acme', repo: 'web' }, ...(answer(...args) as object) };
  }])) as unknown as GitHubAPI;
}

/** The checkout at /web. */
class FakeGit {
  branches = ['main'];
  worktrees: Array<{ path: string; branch: string }> = [];
  api = {
    getGitBranches: async () => ({ current: 'main', all: this.branches, branches: {} }),
    listGitWorktrees: async () => this.worktrees,
    createGitWorktree: async (_dir: string, { branchName, existingBranch, mode }: { branchName?: string; existingBranch?: string; mode: string }) => {
      const branch = branchName ?? existingBranch!;
      if (this.branches.includes(branch) !== (mode === 'existing')) throw new Error(`wrong mode for ${branch}`);
      if (mode === 'new') this.branches.push(branch);
      this.worktrees.push({ path: `/trees/${branch}`, branch });
      return { path: `/trees/${branch}`, branch };
    },
  };
}

let github: FakeGitHub;
let git: FakeGit;
let page: Awaited<ReturnType<typeof mount>>;
const open = async (what: 'issues' | 'pulls' | 'picker') => {
  const header = { headerActionsSlot: null, headerActionsPresentation: 'desktop' as const };
  page = await mount(
    <RuntimeAPIContext value={{ github: github.api, git: git.api, runtime: { platform: 'web', isDesktop: false } } as never}>
      {what === 'issues' ? <IssuesSurface {...header} /> : what === 'pulls' ? <PullRequestsSurface {...header} />
        : <GitHubLinkPicker directory="/web/" open onClose={() => {}} />}
    </RuntimeAPIContext>,
  );
  await settle(30);
};
const click = async (name: Parameters<typeof wholePage.click>[0]) => { await wholePage.click(name); await settle(30); };
const openIssue = async () => { await open('issues'); await click('Open issue #1 Login is slow'); };
const openTab = (name: string) => click(page.select('[role=tab]').find((tab) => tab.textContent.startsWith(name))!);
const openPull = async () => { await open('pulls'); await click('Open pull request #5 Faster login'); };

beforeEach(() => {
  github = new FakeGitHub();
  git = new FakeGit();
  toasts = [];
  localStorage.clear();
  useDirectoryStore.setState({ currentDirectory: '/web' });
  useGitHubScopeStore.setState(useGitHubScopeStore.getInitialState());
  useGitHubIssuesStore.getState().resetForRuntimeSwitch();
  useGitHubPullRequestsStore.getState().resetForRuntimeSwitch();
  useGitHubPendingReviewStore.setState(useGitHubPendingReviewStore.getInitialState());
  useGitHubStatusStore.setState(useGitHubStatusStore.getInitialState());
});

test('a repository that could not be read is read again by Check again', async () => {
  github.down.add('scope');
  await open('issues');
  expect(page.text()).toContain('scope is down');
  github.down.clear();
  await click('Check again');
  expect(page.has('Open issue #1 Login is slow')).toBe(true);
});

test('says the GitHub CLI is missing once it is known to be', async () => {
  github.installed = false;
  await open('pulls');
  expect(page.text()).toContain('GitHub CLI');
  github.installed = true;
  await click('Check again');
  expect(page.has('Open pull request #5 Faster login')).toBe(true);
});

test('typing filters what is loaded, and asks GitHub when nothing there matches', async () => {
  await open('issues');
  const search = async (text: string) => { await page.type('Search issues', text); await settle(650); };
  await search('footer');
  expect(page.all('Open issue #2 Broken footer')).toHaveLength(1);
  expect(page.has('Open issue #1 Login is slow')).toBe(false);
  await search('ancient');
  expect(page.text()).toContain('More results from GitHub');
  expect(page.has('Open issue #900 Ancient crash')).toBe(true);
  await search('#900');
  expect(page.text()).toContain('Open issue #900');
  github.down.add('issuesList');
  await search('nowhere');
  expect(page.text()).toContain("Couldn't search GitHub.");
});

test.each([
  ['issue', openIssue, 'issueComments'],
  ['pull request', openPull, 'pullComments'],
] as const)('comments of one %s that failed to load are not called empty', async (_kind, openIt, route) => {
  github.comments = [{ id: 1, url: '', body: 'Seen here too', author: { login: 'ana' }, createdAt: DATE }];
  github.down.add(route);
  await openIt();
  expect(page.text()).toContain('Comments failed to load');
  expect(page.text()).not.toContain('No comments yet.');
  github.down.clear();
  await click('Retry');
  expect(page.text()).toContain('Seen here too');
});

test('an issue is commented on and closed in one press, and its draft survives a failed post', async () => {
  await openIssue();
  await page.type('Leave a comment on this issue', 'Fixed in 1.2');
  github.down.add('issueComment');
  await click('Close with comment');
  expect(toasts).toEqual(['issueComment is down']);
  expect(github.issues[0].state).toBe('open');
  github.down.clear();
  await click('Close with comment');
  expect(github.comments.map((comment) => comment.body)).toEqual(['Fixed in 1.2']);
  expect(github.issues[0]).toMatchObject({ state: 'closed', stateReason: 'completed' });
  expect(page.has('Reopen issue')).toBe(true);
});

test('a title edit is saved, and one that fails keeps what was typed', async () => {
  await openIssue();
  await click('More issue actions');
  await click('Edit title');
  await page.type('Title', 'Login is quick');
  await click('Close issue');
  await click('Close as completed');
  expect(github.issues[0].state).toBe('closed');
  await click('Edit labels and assignees');
  expect(page.find('Title').value).toBe('Login is quick');
  github.down.add('issueUpdate');
  await click('Save');
  expect(toasts).toEqual(['issueUpdate is down']);
  expect(page.has('Title')).toBe(true);
  github.down.clear();
  await click('Save');
  expect(github.issues[0].title).toBe('Login is quick');
  expect(page.find('Login is quick').tagName).toBe('H1');
});

test('labels and people that could not be read say so, and are there after Retry', async () => {
  await openIssue();
  await click('More issue actions');
  github.down.add('repoMeta');
  await click('Edit labels and assignees');
  expect(page.has('Could not load labels: repoMeta is down. Retry')).toBe(true);
  expect(page.has('Could not load assignees: repoMeta is down. Retry')).toBe(true);
  github.down.clear();
  await click('Retry loading labels');
  await click('bug');
  await click('kim');
  await click('Save');
  expect(github.issues[0]).toMatchObject({ labels: ['bug'], assignees: ['kim'] });
});

test('actions the viewer may not take are off and say why', async () => {
  github.capabilities = { ...all, canPush: false, canComment: false, canPull: false };
  await openPull();
  expect(page.find('Close').getAttribute('title')).toContain('write access');
  expect(page.find('Close').hasAttribute('disabled')).toBe(true);
  expect(page.has('Leave a comment on this pull request')).toBe(false);
});

test('merging uses the method chosen last time in this repository', async () => {
  await openPull();
  await click('Merge pull request options');
  await click('Squash and merge');
  await page.unmount();
  await open('pulls');
  const squash = async () => { await wholePage.click(wholePage.all('Squash and merge').at(-1)!); await settle(30); };
  await squash();
  await squash();
  expect(github.asked).toEqual(['squash']);
  expect(toasts).toEqual(['Pull request merged']);
});

test('a failed check opens to its steps, or says they could not be read', async () => {
  await openPull();
  await openTab('Checks');
  github.down.add('checkJobs').add('checksRerun');
  await click('Expand unit tests');
  expect(page.text()).toContain('The steps failed to load');
  await click('Re-run');
  expect(toasts).toEqual(['checksRerun is down']);
  github.down.clear();
  await click('Collapse unit tests');
  await click('Expand unit tests');
  expect(page.text()).toContain('bun test');
});

test('an issue is linked into the composer by number or from a search', async () => {
  await open('picker');
  const linked = () => useInputStore.getState().attachedFiles?.map((file) => file.filename) ?? [];
  await wholePage.type('Search issues', '#404');
  await settle(120);
  await click('Link #404');
  github.down.add('issueGet');
  await click('Link #404');
  expect(toasts).toEqual(['Not found in this repository', 'issueGet is down']);
  await wholePage.type('Search issues', 'login');
  await settle(100);
  await settle(280);
  await click('Link issue #1 Login is slow');
  expect(toasts.at(-1)).toBe('Issue linked');
  expect(linked()).toEqual(['issue-1.md']);
});

test('a line comment waits for the review, and stays when the review is refused', async () => {
  await openPull();
  await openTab('Code');
  expect(page.text()).toContain('quick');
  await click('Comment on 11');
  await page.type('Comment on src/login.ts:11', 'Quicker how?');
  await click('Add to review');
  expect(page.text()).toContain('Pending');
  github.down.add('pullReview');
  await click('Review pull request, 1 line comment pending');
  await wholePage.type('Review summary', 'One question');
  await click('Submit review');
  expect(toasts.at(-1)).toBe('pullReview is down');
  expect(page.text()).toContain('Quicker how?');
  github.down.clear();
  await click('Submit review');
  expect(github.reviews).toEqual([{ event: 'comment', body: 'One question', comments: [{ path: 'src/login.ts', body: 'Quicker how?', line: 11, side: 'RIGHT' }] }]);
  expect(page.text()).not.toContain('Quicker how?');
  expect(page.has('Review pull request')).toBe(true);
});

test('conversations sit at their line, or above the diff once the line has gone', async () => {
  const at = (id: string, line: number | null, body: string): GitHubReviewThread =>
    ({ id, resolved: false, path: 'src/login.ts', line, diffSide: 'LEFT', comments: [github.remark(body)] });
  github.threads = [at('a', 11, 'Why slow?'), at('b', 400, 'An old one')];
  await openPull();
  await openTab('Code');
  expect(page.text()).toContain('Other conversations (1)');
  // The first is the lost one, above the diff.
  const reply = async () => { await click(page.all('Reply').at(-1)!); };
  await reply();
  await page.type('Reply to this conversation', 'It waits');
  github.down.add('pullThread');
  await reply();
  expect(toasts).toEqual(['Failed to post reply']);
  expect((page.find('Reply to this conversation') as unknown as HTMLTextAreaElement).value).toBe('It waits');
  github.down.clear();
  await reply();
  expect(github.threads[0].comments.map(({ body }) => body)).toEqual(['Why slow?', 'It waits']);
  await click(page.all('Resolve conversation').at(-1)!);
  expect(github.threads[0].resolved).toBe(true);
});

test('a file marked as viewed closes, and opens again when the pull request has a new commit', async () => {
  github.pulls = [{ ...github.pulls[0], headSha: 'one' }];
  await openPull();
  await openTab('Code');
  await click('Mark src/login.ts as viewed');
  expect(page.text()).toContain('1/2 viewed');
  expect(page.has('Expand src/login.ts')).toBe(true);
  await page.unmount();
  github.pulls = [{ ...github.pulls[0], headSha: 'two' }];
  useGitHubPullRequestsStore.getState().resetForRuntimeSwitch();
  await openPull();
  await openTab('Code');
  expect(page.text()).toContain('0/2 viewed');
  expect(page.has('Collapse src/login.ts')).toBe(true);
});

test("an issue's session gets a worktree, and the same one next time", async () => {
  const start = async (where: string) => {
    // The last draft took the app to its folder.
    useSessionUIStore.setState(useSessionUIStore.getInitialState());
    useDirectoryStore.setState({ currentDirectory: '/web' });
    await settle(30);
    await click('Start session from issue');
    if (where === 'here') await click('Current checkout');
    await click(where === 'here' ? 'Open draft' : 'Create worktree');
    return useSessionUIStore.getState().newSessionDraft;
  };
  await openIssue();
  expect(await start('worktree')).toMatchObject({ directoryOverride: '/trees/issue-1-login-is-slow' });
  expect(await start('worktree')).toMatchObject({ directoryOverride: '/trees/issue-1-login-is-slow' });
  git.worktrees = [];
  await start('worktree');
  expect(git.worktrees).toHaveLength(1);
  const here = await start('here');
  expect(here.directoryOverride).toBe('/web');
  expect(here.initialPrompt).toContain('everything about issue 1');
  expect(new Set(toasts)).toEqual(new Set(['Worktree ready — session draft opened', 'Session draft opened']));
});
