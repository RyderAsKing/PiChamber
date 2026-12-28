import { mount, settle, wholePage } from '@/test-kit/page';
import { beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import React from 'react';
import { getDefaultTheme } from '@/lib/theme/themes';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useGitStore } from '@/stores/useGitStore';
import { useUIStore } from '@/stores/useUIStore';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { sessionEvents } from '@/lib/sessionEvents';
import { FakeRepo } from './git/__tests__/fake-repo';

let toasts: string[] = [];
const say = (title: string) => { toasts.push(title); };
mock.module('@/components/ui', () => ({ toast: { success: say, error: say, info: say, warning: say } }));

/** The diff's renderer needs a real browser; this shows the text it is given. */
mock.module('./PierreDiffViewer', () => ({
  PierreDiffViewer: ({ modified, fileDiff, fileName }: { modified: string; fileName: string; fileDiff?: { additionLines: string[] } }) => (
    <pre title={`Diff of ${fileName}`}>{modified || fileDiff?.additionLines.join('')}</pre>
  ),
}));
mock.module('@/contexts/DiffWorkerProvider', () => ({ warmDiffWorkers: () => {} }));
const theme = { currentTheme: getDefaultTheme(false), availableThemes: [], lightThemeId: '', darkThemeId: '' };
mock.module('@/contexts/useThemeSystem', () => ({ useThemeSystem: () => theme, useOptionalThemeSystem: () => null }));

const { GitView } = await import('./GitView');
await import('./DiffView');
const { CreatePullRequestForm } = await import('./git/CreatePullRequestForm');
const { RuntimeAPIContext } = await import('@/contexts/runtimeAPIContext');

/** Whether the header has little room. */
let isNarrow = false;
mock.module('@/hooks/useIsNarrow', () => ({ useIsNarrow: () => isNarrow }));

let repo: FakeRepo;
let page: Awaited<ReturnType<typeof mount>>;
type Props = Partial<React.ComponentProps<typeof GitView>>;
const view = (props: Props = {}) => (
  <RuntimeAPIContext value={{ git: repo.api, runtime: { platform: 'web', isDesktop: false } } as never}><GitView isActive {...props} /></RuntimeAPIContext>
);
const open = async (files: Record<string, string> = {}, props: Props = {}) => {
  Object.assign(repo.files, files);
  page = await mount(view(props));
  await settle(60);
};
const click = async (name: string) => { await wholePage.click(name); await settle(20); };
const menu = async (item: string) => { await click('Repository views'); await click(item); };
const heading = () => page.find('Select change mode').textContent.trim();
const message = () => (page.find('Commit message') as unknown as HTMLTextAreaElement).value;

beforeEach(() => {
  repo = new FakeRepo();
  toasts = [];
  isNarrow = false;
  localStorage.clear();
  useGitStore.getState().resetForRuntimeSwitch(getRuntimeKey());
  useDirectoryStore.setState({ currentDirectory: `/repo-${Math.random()}` });
  useUIStore.setState({ pendingDiffFile: null, pendingDiffScope: null, diffFileLayout: {}, gitChangesViewMode: 'flat' });
  spyOn(console, 'error').mockImplementation(() => {});
});

/** The rows, each as `letter path (what is staged)`. */
const changes = () => page.select('div[role=button]').map((row) => {
  const [letter, ...rest] = row.textContent.replace(/\+1-1$/, '').split(/(?=Staged$|Partly staged$|Not staged$|Conflict$)/).join('|').split(/^(.)/).filter(Boolean);
  return `${letter} ${rest.join('').replace('|', ', ')}`;
});
const row = (path: string) => page.select('div[role=button]').find((element) => element.textContent.includes(path))!;
const toggle = async (path: string) => { await page.click(row(path)); await settle(20); };
const diffOf = (path: string) => (page.has(`Diff of ${path}`) ? page.find(`Diff of ${path}`).textContent.trim() : null);
const enabled = (name: string) => !page.find(name).hasAttribute('disabled');

test.each(['desktop', 'mobile'] as const)('on %s, a repository that cannot be read says why, and can be asked again', async (chrome) => {
  repo.broken.set('status', 'fetch failed');
  await open({ 'x.ts': ' M' }, { chrome });
  expect(page.lines()).toEqual(expect.arrayContaining(['Failed to load repository', 'fetch failed']));
  repo.broken.clear();
  await click('Retry');
  expect(page.lines().join()).toContain('x.ts');
});

describe('the changes', () => {
  const four = { 'b.ts': ' M', 'a.ts': 'M ', 'c.ts': 'MM', 'new.ts': '??' };

  test.each([
    ['All', ['M a.ts, Staged', 'M b.ts, Not staged', 'M c.ts, Partly staged', '? new.ts, Not staged'], 'head change'],
    ['Changed', ['M b.ts', 'M c.ts', '? new.ts'], 'unstaged change'],
    ['Staged', ['M a.ts', 'M c.ts'], 'staged change'],
    ['Branch', ['M committed.ts'], 'since main'],
  ])('%s lists its files and shows its side of each', async (scope, expected, diff) => {
    await open(four);
    await click('Select change mode');
    await click(scope);
    expect(changes()).toEqual(expected);
    expect(heading()).toBe(`${scope} ${expected.length} file${expected.length === 1 ? '' : 's'}`);
    const path = scope === 'Branch' ? 'committed.ts' : 'c.ts';
    await toggle(path);
    expect(diffOf(path)).toBe(diff);
    await toggle(path);
    expect(diffOf(path)).toBeNull();
  });

  test.each([
    [{ 'x.ts': ' M' }, 'Stage x.ts', 'stage x.ts', ['M x.ts, Staged']],
    [{ 'x.ts': '??' }, 'Stage x.ts', 'stage x.ts', ['A x.ts, Staged']],
    [{ 'x.ts': 'M ' }, 'Unstage x.ts', 'unstage x.ts', ['M x.ts, Not staged']],
    [{ 'x.ts': 'MM' }, 'Stage the rest of x.ts', 'stage x.ts', ['M x.ts, Staged']],
    [{ 'x.ts': 'MM' }, 'Revert unstaged changes in x.ts', 'revert x.ts (working)', ['M x.ts, Staged']],
    [{ 'x.ts': ' M', 'y.ts': ' M' }, 'Revert changes in x.ts', 'revert x.ts (working)', ['M y.ts, Not staged']],
  ] as const)('from %j, "%s"', async (before, action, done, after) => {
    await open(before);
    await toggle('x.ts');
    await click(action);
    expect(repo.done).toEqual([done]);
    expect(changes()).toEqual([...after]);
  });

  test('say why an action or a diff failed, and try the diff again', async () => {
    await open({ 'x.ts': ' M' });
    repo.broken.set('diff', 'no such object');
    await toggle('x.ts');
    expect(page.text()).toContain('Failed to load diffno such object');
    repo.broken.clear();
    await click('Retry');
    expect(diffOf('x.ts')).toBe('head change');
    repo.broken.set('stage', 'index.lock exists');
    await click('Stage x.ts');
    expect(toasts).toEqual(['index.lock exists']);
    expect(enabled('Stage x.ts')).toBe(true);
  });

  test('show what an action did, though an older read of the status is still under way', async () => {
    await open({ 'x.ts': ' M' });
    await toggle('x.ts');
    let answer = () => {};
    repo.held.set('status', new Promise((resolve) => { answer = resolve; }));
    const { currentDirectory } = useDirectoryStore.getState();
    const older = useGitStore.getState().fetchStatus(currentDirectory, repo.api);
    repo.held.clear();
    await click('Stage x.ts');
    answer();
    await settle(() => older);
    expect(changes()).toEqual(['M x.ts, Staged']);
  });

  test('say when there is no text to compare', async () => {
    repo.binary = ['song.mp3'];
    await open({ 'song.mp3': ' M', 'logo.png': ' M' });
    await toggle('song.mp3');
    expect(page.has('Content of this file cannot be viewed.')).toBe(true);
    await toggle('logo.png');
    expect(page.select('img').map((image) => image.getAttribute('alt'))).toEqual(['Original: logo.png', 'Modified: logo.png']);
  });

  test('open from elsewhere at the file asked for, even in another scope', async () => {
    await open(four);
    await settle(() => useUIStore.setState({ pendingDiffFile: 'c.ts', pendingDiffScope: 'staged' }));
    await settle(20);
    expect([heading(), diffOf('c.ts'), diffOf('a.ts')]).toEqual(['Staged 2 files', 'staged change', null]);
    await click('Select change mode');
    await click('Changed');
    expect(diffOf('c.ts')).toBeNull();
  });

  test('open or close all at once, and only one file when asked', async () => {
    await open(four);
    await menu('Expand all');
    expect(['a.ts', 'b.ts', 'c.ts', 'new.ts'].map(diffOf)).toEqual(Array(4).fill('head change'));
    await menu('Collapse all');
    expect(page.all('Diff of a.ts')).toEqual([]);
    await page.render(view({ onlyFilePath: 'c.ts' }));
    expect([changes(), heading()]).toEqual([['M c.ts, Partly staged'], 'All · c.ts']);
    // A file with nothing to show would leave the panel looking empty.
    await page.render(view({ onlyFilePath: 'clean.ts' }));
    expect(changes()).toHaveLength(4);
  });

  test('stay out of the way with nothing changed or no repository', async () => {
    await open();
    expect([heading(), changes(), page.has('Commit message')]).toEqual(['Branch 1 file', ['M committed.ts'], false]);
    await page.unmount();
    repo.current = 'main';
    useDirectoryStore.setState({ currentDirectory: '/on-main' });
    await open();
    expect(page.has('Select change mode')).toBe(true);
    expect(page.text()).toContain('clean');
    await click('Select change mode');
    await click('Last turn');
    expect(page.text()).toContain('No last turn changes to display');
    await page.unmount();
    repo.isRepository = false;
    useDirectoryStore.setState({ currentDirectory: '/plain' });
    await open();
    expect(page.text()).toContain('No last turn changes to display');
  });
});

describe('committing', () => {
  test('needs a message and something staged', async () => {
    await open({ 'a.ts': ' M' });
    await page.type('Commit message', 'my change');
    expect([page.has('Stage files to enable commit.'), enabled('Commit')]).toEqual([true, false]);
    await toggle('a.ts');
    await click('Stage a.ts');
    expect(enabled('Commit')).toBe(true);
    await page.type('Commit message', '  ');
    expect(enabled('Commit')).toBe(false);
  });

  test('commits what is staged and clears the message', async () => {
    await open({ 'b.ts': 'M ', 'a.ts': 'MM', 'c.ts': ' M' });
    await page.type('Commit message', ' my change ');
    await click('Commit');
    expect(repo.done).toEqual(['commit "my change" a.ts b.ts']);
    expect([message(), toasts, changes()]).toEqual(['', ['Commit created'], ['M a.ts, Not staged', 'M c.ts, Not staged']]);
  });

  test('keeps the message when git refuses', async () => {
    await open({ 'a.ts': 'M ' });
    repo.broken.set('commit', 'hook failed');
    await page.type('Commit message', 'my change');
    await click('Commit');
    expect([message(), toasts, enabled('Commit')]).toEqual(['my change', ['hook failed'], true]);
  });

  test.each([
    ['sends it', {}, 0, ['fetch origin', 'push'], 'Pushed to origin'],
    ['takes in new commits first', {}, 1, ['fetch origin', 'pull origin/feature (rebase)', 'push'], 'Pushed to origin'],
    ['stops where a pull would touch other changes', { 'b.ts': ' M' }, 1, ['fetch origin'], 'Commit or stash your changes before syncing'],
  ])('commit and sync %s', async (_, others, unfetched, done, toast) => {
    repo.unfetched = unfetched;
    await open({ 'a.ts': 'M ', ...others });
    await page.type('Commit message', 'my change');
    await click('Commit and sync');
    expect(repo.done.slice(1)).toEqual(done);
    expect(toasts).toEqual(['Commit created', toast]);
  });

  test('keeps a message for each folder', async () => {
    const folder = (currentDirectory: string) => settle(() => useDirectoryStore.setState({ currentDirectory })).then(() => settle(60));
    useDirectoryStore.setState({ currentDirectory: '/one' });
    await open({ 'a.ts': 'M ' });
    await page.type('Commit message', 'about one');
    await folder('/two');
    expect(message()).toBe('');
    await page.type('Commit message', 'about two');
    await folder('/one');
    expect(message()).toBe('about one');
    await click('Commit');
    await page.unmount();
    useGitStore.getState().resetForRuntimeSwitch(getRuntimeKey());
    await open({ 'a.ts': 'M ' });
    expect(message()).toBe('');
    await folder('/two');
    expect(message()).toBe('about two');
  });
});

describe('syncing', () => {
  test.each([
    ['nothing new', {}, ['fetch origin'], 'Already up to date'],
    ['commits to send', { ahead: 2 }, ['fetch origin', 'push'], 'Pushed to origin'],
    ['commits to take in', { unfetched: 2 }, ['fetch origin', 'pull origin/feature (rebase)'], 'Pulled 2 files from origin'],
    ['both', { ahead: 1, unfetched: 1 }, ['fetch origin', 'pull origin/feature (rebase)', 'push'], 'Pulled 1 file from origin and pushed to upstream'],
    ['new commits but unsaved work', { unfetched: 1, files: { 'a.ts': ' M' } }, ['fetch origin'], 'Commit or stash your changes before syncing'],
    ['a remote that is away', { broken: new Map([['fetch', 'could not resolve host']]) }, ['fetch origin'], 'could not resolve host'],
  ])('with %s', async (_, state, done, toast) => {
    Object.assign(repo, state);
    await open();
    await click('Sync changes');
    expect([repo.done, toasts]).toEqual([done, [toast]]);
    // With commits to take in and work in the way, it waits for that to be saved.
    expect(enabled('Sync changes')).toBe(!toast.startsWith('Commit or stash'));
  });

  test.each([[0, false], [1, true]])('a narrow header with %d commits to send: keeps its button is %p', async (ahead, keeps) => {
    isNarrow = true;
    repo.ahead = ahead;
    await open();
    expect(page.has('Sync changes')).toBe(keeps);
    await click('Repository views');
    await wholePage.click(wholePage.all('Sync changes').at(-1)!);
    await settle(20);
    expect(toasts).toEqual([keeps ? 'Pushed to origin' : 'Already up to date']);
  });

  test('fetches from any remote, one it was only told of by a branch too', async () => {
    repo.remotes = [];
    repo.branches = ['feature', 'main'];
    repo.branches.push('remotes/fork/main');
    await open();
    await menu('Fetch from fork');
    expect([repo.done, toasts]).toEqual([['fetch fork'], ['Fetched from fork']]);
  });
});

describe('branches', () => {
  const picker = () => click('feature');

  test('checks one out, remote ones too', async () => {
    await open();
    await picker();
    await click('origin/main');
    expect([repo.done, toasts]).toEqual([['checkout origin/main'], ['Checked out origin/main']]);
    expect(page.has('main')).toBe(true);
  });

  const create = async (name: string) => {
    await picker();
    await click('Create new branch...');
    await wholePage.type('New branch name', name);
    await wholePage.press('New branch name', 'Enter', { isComposing: true });
    expect(repo.done).toEqual([]);
    await wholePage.press('New branch name', 'Enter');
    await settle(20);
  };

  test.each([
    ['sends it to the remote', null, ['Created branch try-this', 'Set upstream for try-this to origin']],
    ['keeps it when the remote refuses', 'push', ['Created branch try-this', 'Branch created locally, but failed to set upstream.']],
  ])('makes one from where you are and %s', async (_, broken, said) => {
    if (broken) repo.broken.set(broken, 'denied');
    await open();
    await create('try this');
    expect(repo.done).toEqual(['branch try-this from feature', 'checkout try-this', 'push origin/try-this --set-upstream']);
    expect([toasts, page.has('try-this')]).toEqual([said, true]);
  });

  test('keeps the name typed when git refuses it, and asks which remote when there are several', async () => {
    repo.broken.set('branch', 'already exists');
    repo.remotes.push({ name: 'fork', fetchUrl: '', pushUrl: '' });
    await open();
    await create('taken');
    await click('fork');
    expect(toasts).toEqual(['already exists']);
    repo.broken.clear();
    await click('fork');
    expect(repo.done.at(-1)).toBe('push fork/taken --set-upstream');
  });
});

describe('updating the branch', () => {
  const update = async (operation: 'Merge' | 'Rebase' = 'Merge') => {
    await menu('Update branch');
    if (operation === 'Rebase') await wholePage.click(wholePage.all('Rebase')[0]!);
    await wholePage.click(wholePage.all(operation).at(-1)!);
    await settle(20);
  };

  test.each([
    ['Merge', 'merge origin/main', 'Merged origin/main into feature'],
    ['Rebase', 'rebase origin/main', 'Rebased feature onto origin/main'],
  ] as const)('%s starts from the default branch as the remote has it', async (operation, done, said) => {
    await open();
    await update(operation);
    expect(repo.done).toEqual(['fetch origin/main', done]);
    expect(wholePage.lines()).toEqual(expect.arrayContaining(['Fetched origin/main', said, 'Repository status updated']));
    await click('Done');
  });

  test('offers no branch to merge into itself', async () => {
    repo.current = 'main';
    repo.remotes = [];
    repo.branches = ['feature', 'main'];
    await open({ 'x.ts': ' M' });
    await menu('Update branch');
    expect(wholePage.has('Select branch')).toBe(true);
  });

  test('says what went wrong', async () => {
    repo.broken.set('merge', 'refusing to merge unrelated histories');
    await open();
    await update();
    expect(wholePage.lines()).toEqual(expect.arrayContaining(['refusing to merge unrelated histories', 'Close']));
  });

  test.each([
    ['restores it', null, true, ['restore stash'], ['Merged origin/main into feature', 'Stashed changes restored'], { 'a.ts': 'M ' }],
    ['leaves it stashed when told to', null, false, [], ['Merged origin/main into feature'], {}],
    ['restores it when the merge fails', 'merge', true, ['restore stash'], ['broken pipe'], { 'a.ts': 'M ' }],
  ] as const)('stashes unsaved work first and %s', async (_, broken, restore, after, said, files) => {
    await open({ 'a.ts': 'M ' });
    await update();
    expect(wholePage.has('Uncommitted changes')).toBe(true);
    if (broken) repo.broken.set(broken, 'broken pipe');
    if (!restore) await click('Restore stashed changes after merge');
    await wholePage.click(wholePage.all('Merge').at(-1)!);
    await settle(30);
    expect(repo.done).toEqual(['fetch origin/main', 'merge origin/main, refused', 'stash (with new files)', 'merge origin/main', ...after]);
    expect([toasts, repo.files]).toEqual([[...said], files]);
  });

  test.each([['Merge', 'merge'], ['Rebase', 'rebase']] as const)('%s conflicts can be given up, or finished once resolved', async (operation, name) => {
    repo.conflictsWith = { conflictFiles: ['both.ts'] };
    await open();
    await update(operation);
    expect(wholePage.lines()).toEqual(expect.arrayContaining(['Conflicted files:', 'both.ts']));
    await click('Continue later');
    await page.unmount();
    await open();
    expect(page.lines()).toContain(`${operation} in progress: 1 conflict`);

    repo.files = { 'both.ts': 'M ' };
    await page.unmount();
    useGitStore.getState().resetForRuntimeSwitch(getRuntimeKey());
    await open();
    await click('Continue');
    expect(toasts.at(-1)).toBe(`${operation} conflicts detected`);
    repo.conflictsWith = null;
    await click('Continue later');
    await click('Continue');
    expect([repo.done.at(-1), toasts.at(-1)]).toEqual([`continue ${name}`, name === 'merge' ? 'Merge completed' : 'Rebase step completed']);
    expect(page.has('Continue')).toBe(false);
  });

  test('a merge begun elsewhere shows every kind of conflict, and can be given up', async () => {
    repo.inProgress = 'merge';
    await open({ 'added.ts': 'AA', 'changed.ts': 'UU', 'deleted.ts': 'DU', 'fine.ts': 'M ' });
    expect(page.lines()).toContain('Merge in progress: 3 conflicts');
    expect(changes()).toEqual(['! added.ts, Conflict', '! changed.ts, Conflict', '! deleted.ts, Conflict', 'M fine.ts, Staged']);
    await toggle('changed.ts');
    expect([page.has('Revert changes in changed.ts'), page.has('Mark changed.ts as resolved')]).toEqual([false, true]);
    await click('Resolve with AI');
    const dialog = wholePage.lines().slice(wholePage.lines().indexOf('Conflicted files:'));
    expect(dialog.filter((line) => line.endsWith('.ts'))).toEqual(['added.ts', 'changed.ts', 'deleted.ts']);
    await click('Continue later');
    await click('Abort');
    expect([repo.done, toasts, page.has('Abort')]).toEqual([['abort merge'], ['Merge aborted'], false]);
  });
});

describe('on a phone', () => {
  const phone: Props = { chrome: 'mobile' };
  const group = (title: string) => {
    const lines = page.lines();
    const from = lines.indexOf(title);
    return from === -1 ? null : lines.slice(from + 1).filter((line) => /\.ts$|^Changes$|^Commit$/.test(line)).join().split(/,?(?:Changes|Commit)/)[0]!.split(',').filter(Boolean);
  };

  test('taps move files at once, and reach git one group at a time, in order', async () => {
    let letGo = () => {};
    repo.held.set('stage', new Promise((resolve) => { letGo = resolve; }));
    await open({ 'a.ts': ' M', 'b.ts': ' M', 'c.ts': ' M', 'd.ts': 'M ' }, phone);
    await click('Stage a.ts');
    await page.click('Stage b.ts');
    await page.click('Stage c.ts');
    await click('Unstage d.ts');
    expect([group('Staged'), group('Changes'), repo.done]).toEqual([['a.ts', 'b.ts', 'c.ts'], ['d.ts'], ['stage a.ts']]);
    // Closing the panel does not lose what was tapped.
    await page.unmount();
    await settle(letGo);
    await settle(20);
    expect(repo.done).toEqual(['stage a.ts', 'stage b.ts c.ts', 'unstage d.ts']);
  });

  test('folders of the tree close, and move or show all that is in them', async () => {
    useUIStore.setState({ gitChangesViewMode: 'tree' });
    await open({ 'src/a.ts': ' M', 'src/lib/b.ts': ' M', 'top.ts': ' M' }, phone);
    expect(group('Changes')).toEqual(['a.ts', 'top.ts']);
    await click('lib');
    expect(group('Changes')).toEqual(['b.ts', 'a.ts', 'top.ts']);
    await click('src');
    expect(group('Changes')).toEqual(['top.ts']);
    await click('Stage all changes in src');
    expect([repo.done, group('Changes')]).toEqual([['stage src/a.ts src/lib/b.ts'], ['top.ts']]);
  });

  test('a file git would not stage goes back', async () => {
    repo.broken.set('stage', 'index.lock exists');
    await open({ 'a.ts': ' M', 'b.ts': 'M ' }, phone);
    await click('Stage all changes');
    expect([group('Staged'), group('Changes'), toasts]).toEqual([['b.ts'], ['a.ts'], ['index.lock exists']]);
  });

  test('reverting everything asks first, and counts what failed', async () => {
    repo.broken.set('revert b.ts', 'busy');
    await open({ 'a.ts': ' M', 'b.ts': 'M ' }, phone);
    await click('Revert all');
    expect(repo.done).toEqual([]);
    await wholePage.click(wholePage.all('Revert all').at(-1)!);
    await settle(20);
    expect([repo.done, toasts, repo.files]).toEqual([['revert b.ts (all)', 'revert a.ts (all)'], ['Reverted 1 file, 1 failed'], { 'b.ts': 'M ' }]);
  });

  test('a file opens on its own page', async () => {
    await open({ 'a.ts': 'MM' }, { ...phone, initialDiffPath: 'a.ts', initialDiffStaged: true });
    expect(diffOf('a.ts')).toBe('staged change');
    await click('Back');
    repo.broken.set('diff', 'no such object');
    await click('a.ts');
    expect(page.lines()).toContain('no such object');
    repo.broken.clear();
    await click('Retry');
    expect(diffOf('a.ts')).toBe('staged change');
  });

  test('an open file follows what changes in it', async () => {
    await open({ 'a.ts': ' M' }, { ...phone, initialDiffPath: 'a.ts' });
    expect(diffOf('a.ts')).toBe('full change');
    repo.text = 'edited again';
    sessionEvents.requestGitRefresh({ directory: useDirectoryStore.getState().currentDirectory, paths: ['a.ts'] });
    await settle(60);
    expect(diffOf('a.ts')).toBe('edited again');
  });

  test('a changed picture shows before and after', async () => {
    await open({ 'logo.png': ' M' }, { ...phone, initialDiffPath: 'logo.png' });
    expect(page.select('img').map((image) => image.getAttribute('alt'))).toEqual(['Original: logo.png', 'Modified: logo.png']);
  });

  test('a commit says what is missing', async () => {
    await open({ 'a.ts': 'M ' }, phone);
    await page.type('Commit message', 'my change');
    await click('Commit');
    expect(repo.done).toEqual(['commit "my change" a.ts']);
    expect(page.lines()).toContain('Working tree clean');
  });
});

describe('commits', () => {
  test('history marks where the branch begins', async () => {
    await open();
    await menu('History');
    const lines = wholePage.lines();
    const order = ['the newest commit', 'the middle commit', 'feature', 'the base commit'].map((line) => lines.lastIndexOf(line));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
  });

  test('show their files and diffs, and say what could not be read', async () => {
    repo.commitFiles = [{ path: 'a.ts' }, { path: 'long.ts', insertions: 501 }, { path: 'b.ts', changeType: 'R' }, { path: 'c.bin', isBinary: true }];
    repo.broken = new Map([['commit files', 'bad object'], ['commit diff', 'bad blob']]);
    await open();
    await menu('History');
    await click('the newest commit');
    expect(wholePage.lines()).toContain('Failed to load files: bad object');
    repo.broken.delete('commit files');
    await click('Retry');
    await click('a.ts');
    expect(wholePage.lines()).toContain('Failed to load diff: bad blob');
    repo.broken.clear();
    await click('Retry');
    expect(wholePage.lines()).toContain('a.ts in newest');
    for (const path of ['long.ts', 'b.ts', 'c.bin']) await click(path);
    expect(wholePage.lines()).toEqual(expect.arrayContaining(['Large diff (502 changed lines)', 'Renamed file — diff not supported', 'Binary file — no diff available']));
    await click('Render anyway');
    expect(wholePage.lines()).toContain('long.ts in newest');
  });

  const act = async (...names: string[]) => {
    await menu('Graph');
    await click('the middle commit');
    for (const name of names) await click(name);
  };

  test.each([
    ['Checkout', 'checkout middle'],
    ['Cherry-pick', 'cherry-pick middle'],
    ['Revert', 'revert middle'],
    ['Merge into current', 'merge middle'],
    ['Rebase onto this', 'rebase middle'],
    ['Soft — keep staged', 'reset soft middle'],
    ['Hard — discard all changes', 'reset hard (forced) middle'],
  ])('can be used from the graph: %s asks first', async (action, done) => {
    await open();
    const ask = async () => {
      if (done.startsWith('reset')) await click('Reset...');
      await click(action);
    };
    await act();
    await ask();
    await click('Cancel');
    expect(repo.done).toEqual([]);
    await ask();
    await click('Confirm');
    expect(repo.done).toEqual([done]);
  });

  test.each([
    ['Cherry-pick', ['Conflict'], false],
    ['Merge into current', [], true],
  ] as const)('that conflict on %s say what to do', async (action, said, asksPi) => {
    repo.conflictsWith = { conflictFiles: ['both.ts'] };
    await open();
    await act(action, 'Confirm');
    expect([toasts, wholePage.has('Conflicted files:')]).toEqual([[...said], asksPi]);
  });

  test('that git refuses to use stay in view, with a branch from one to try again', async () => {
    await open();
    repo.broken.set('checkout', 'would be overwritten');
    await act('Checkout', 'Confirm', 'Create branch here');
    await wholePage.type('Branch name', 'from-here');
    await wholePage.press('Branch name', 'Enter');
    await settle(20);
    expect([repo.done, toasts]).toEqual([['checkout middle', 'branch from-here from middle'], ['would be overwritten', 'Created branch from-here']]);
  });
});

describe('stashes', () => {
  test.each([
    ['Apply', 'apply stash@{1}', 'Stash applied', 2],
    ['Pop', 'pop stash@{1}', 'Stash popped', 1],
    ['Drop', 'drop stash@{1}', 'Stash dropped', 1],
  ])('%s', async (action, done, said, left) => {
    repo.stashes = ['latest work', 'older work'];
    await open();
    await menu('Stashes');
    await wholePage.type('Search stashes', 'older');
    expect(wholePage.lines()).toEqual(expect.arrayContaining(['older work', '· 2 days ago · 1 file', '#2']));
    await click(action);
    if (action === 'Drop') {
      expect(repo.done).toEqual([]);
      await click('Drop');
    }
    expect([repo.done, toasts, repo.stashes.length]).toEqual([[done], [said], left]);
  });

  test('are made with a name, and say why they could not be', async () => {
    await open({ 'a.ts': ' M', 'b.ts': ' M' });
    repo.broken.set('stashes', 'locked');
    await menu('Stashes');
    expect(wholePage.lines()).toContain('Failed to load stashes: locked');
    repo.broken.clear();
    await click('Retry');
    await wholePage.type('Stash name', 'for later');
    repo.broken.set('stash', 'index.lock exists');
    await click('Stash 2 files');
    repo.broken.clear();
    await click('Stash 2 files');
    expect([repo.done.at(-1), toasts, wholePage.has('for later')]).toEqual(['stash for later', ['index.lock exists', 'Changes stashed'], true]);
  });
});

test('a file opened from its changes does not replace one opened while it was checked', async () => {
  let answer!: () => void;
  const content = new Promise<{ content: string }>((resolve) => { answer = () => resolve({ content: 'x' }); });
  Object.assign(repo.files, { 'a.ts': ' M' });
  page = await mount(
    <RuntimeAPIContext value={{ git: repo.api, files: { readFile: () => content }, runtime: { platform: 'web', isDesktop: false } } as never}><GitView isActive /></RuntimeAPIContext>,
  );
  await settle(60);
  await toggle('a.ts');
  const [directory, ui] = [useDirectoryStore.getState().currentDirectory!, useUIStore.getState()];
  const opened = () => useUIStore.getState().contextPanelByDirectory[directory]?.tabs.map((tab) => tab.targetPath);
  await click('Open this file in editor at change');
  ui.openContextFile(directory, `${directory}/later.ts`);
  answer();
  await settle(20);
  expect(opened()).toEqual([`${directory}/later.ts`]);
  await click('Open this file in editor at change');
  expect(opened()).toContain(`${directory}/a.ts`);
});

test('a pull request keeps its text and the branch it goes to while its form is closed', async () => {
  repo.branches.push('remotes/origin/release');
  const form = (
    <RuntimeAPIContext value={{ git: repo.api } as never}>
      <CreatePullRequestForm directory="/repo" headBranch="feature" defaultBranch="main" hasUpstream onCollapse={() => {}} />
    </RuntimeAPIContext>
  );
  page = await mount(form);
  await settle(20);
  await wholePage.type('Pull request title', 'Ship it');
  await click('Base branch');
  await click('release');
  await page.unmount();
  page = await mount(form);
  await settle(20);
  const title = page.find('Pull request title') as unknown as HTMLInputElement;
  expect([title.value, page.find('Base branch').textContent]).toEqual(['Ship it', 'release']);
});
