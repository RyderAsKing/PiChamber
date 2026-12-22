import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { pass } from '@/test-kit/clock';
import { deferred, mountHook, setGlobal, settle } from '@/test-kit/page';
import type { GitFileDiffResponse, GitLogOptions, GitStatus } from '@/lib/api/types';
import { getRuntimeKey } from '@/lib/runtime-switch';
import type { GitAPI } from './git/gitStoreTypes';
import * as gitStore from './useGitStore';

const { useGitStore } = gitStore;
const store = () => useGitStore.getState();
const at = (directory = '/repo') => store().directories.get(directory);

const [SECOND, MINUTE] = [1_000, 60_000];

/** One repository per folder. `hold` keeps a request open until it is let go; `broken` ones fail. */
const createGit = () => {
  const calls: string[] = [];
  const held = new Map<string, ReturnType<typeof deferred<void>>>();
  const git = {
    isRepository: true,
    status: { current: 'main', tracking: null, ahead: 0, behind: 0, files: [], isClean: true } as GitStatus,
    branches: ['main'],
    commits: 1,
    diff: { original: 'old', modified: 'new' },
    broken: new Set<string>(),
    calls,
    /** What was asked for since the last look. */
    asked: () => calls.splice(0),
    hold: (name: string) => {
      const gate = deferred<void>();
      held.set(name, gate);
      return () => { held.delete(name); return settle(() => gate.resolve()); };
    },
  };
  const answer = async <T,>(name: string, detail: string, value: () => T): Promise<T> => {
    calls.push(detail ? `${name} ${detail}` : name);
    // The answer is what the repository looked like when it was asked.
    const result = structuredClone(value());
    await (held.get(name) ?? held.get(`${name} ${detail}`))?.promise;
    if (git.broken.has(name)) throw new Error(`${name} failed`);
    return result;
  };
  const log = (options?: GitLogOptions) => Object.entries(options ?? {}).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${value}`).join(' ');
  const api: GitAPI = {
    checkIsGitRepository: () => answer('check', '', () => git.isRepository),
    getGitStatus: () => answer('status', '', () => git.status),
    getGitBranches: () => answer('branches', '', () => ({ all: git.branches, current: 'main', branches: {} })),
    getGitLog: (_directory, options) => answer('log', log(options), () => ({ all: [], latest: null, total: git.commits })),
    getRemotes: () => answer('remotes', '', () => [{ name: 'origin', fetchUrl: '', pushUrl: '' }]),
    getGitFileDiff: (_directory, { path }) => answer('diff', path, () => ({ ...git.diff, path }) as GitFileDiffResponse),
  };
  return Object.assign(git, { api });
};

const file = (path: string, index = ' ', working = 'M') => ({ path, index, working_dir: working });
const withFiles = (...files: GitStatus['files']): GitStatus => ({ current: 'main', tracking: null, ahead: 0, behind: 0, files, isClean: files.length === 0 });

let git = createGit();
// Failures are logged; the tests make plenty.
const error = spyOn(console, 'error').mockImplementation(() => {});
afterAll(() => error.mockRestore());
beforeEach(() => {
  localStorage.clear();
  store().resetForRuntimeSwitch(getRuntimeKey());
  git = createGit();
});

/** The status, loaded and shown. */
const load = async (status = git.status, directory = '/repo') => {
  git.status = status;
  await settle(() => store().fetchStatus(directory, git.api));
  git.asked();
};

describe('opening the Git panel', () => {
  test('asks once for what is missing, then again as each part gets old', async () => {
    await settle(() => Promise.all([store().ensureAll('/repo', git.api), store().ensureAll('/repo', git.api)]));
    expect(git.asked()).toEqual(['check', 'status', 'branches', 'log maxCount=25', 'remotes']);
    expect(at()).toMatchObject({ isGitRepo: true, status: git.status, branches: { all: ['main'] }, log: { total: 1 }, remotes: [{ name: 'origin' }] });

    const reopen = async (after: number) => {
      await pass(after);
      await settle(() => store().ensureAll('/repo', git.api));
      return git.asked();
    };
    expect(await reopen(14 * SECOND)).toEqual([]);
    expect(await reopen(1 * SECOND)).toEqual(['status']);
    expect(await reopen(15 * SECOND)).toEqual(['status', 'log maxCount=25']);
    expect(await reopen(30 * SECOND)).toEqual(['check', 'status', 'branches', 'log maxCount=25']);
    expect(await reopen(4 * MINUTE)).toEqual(['check', 'status', 'branches', 'log maxCount=25', 'remotes']);
  });

  test('in a plain folder asks nothing more', async () => {
    git.isRepository = false;
    await settle(() => store().ensureAll('/plain', git.api));
    expect(git.asked()).toEqual(['check']);
    expect(at('/plain')).toMatchObject({ isGitRepo: false, status: null, isLoadingStatus: false });
    git.isRepository = true;
    await settle(() => store().fetchStatus('/plain', git.api));
    expect(at('/plain')?.isGitRepo).toBe(true);
  });

  test('elsewhere reads the status only when it is five seconds old', async () => {
    const ensure = () => settle(() => store().ensureStatus('/repo', git.api));
    await ensure();
    expect(git.asked()).toEqual(['check', 'status']);
    await pass(4 * SECOND);
    await ensure();
    expect(git.asked()).toEqual([]);
    await pass(1 * SECOND);
    await ensure();
    expect(git.asked()).toEqual(['status']);
  });

  test('shows what it had while it reads again, and after a failure', async () => {
    await settle(() => store().ensureAll('/repo', git.api));
    const before = at();
    await pass(6 * MINUTE);
    git.commits = 2;
    const release = git.hold('status');
    await settle(() => { void store().ensureAll('/repo', git.api); });
    expect(at()).toMatchObject({ status: before?.status, log: before?.log, isLoadingStatus: false, isLoadingLog: false });
    git.broken = new Set(['status', 'branches', 'log', 'remotes']);
    await release();
    expect(git.asked()).toContain('remotes');
    expect(at()).toEqual({ ...before!, lastRepoCheckAt: Date.now() });

    git.broken.clear();
    await settle(() => store().ensureAll('/repo', git.api));
    expect(at()?.log?.total).toBe(2);
  });
});

describe('a refresh', () => {
  test('asks even when nothing is old, and shows that it is loading', async () => {
    await settle(() => store().ensureAll('/repo', git.api));
    git.asked();
    const releases = [git.hold('status'), git.hold('log')];
    await settle(() => {
      void store().fetchStatus('/repo', git.api);
      void store().fetchLog('/repo', git.api, 50);
      void store().fetchLog('/repo', git.api, 50);
    });
    expect(git.asked()).toEqual(['status', 'log maxCount=50']);
    expect(at()).toMatchObject({ isLoadingStatus: true, isLoadingLog: true });
    for (const release of releases) await release();
    expect(at()).toMatchObject({ isLoadingStatus: false, isLoadingLog: false, logMaxCount: 50 });
  });

  test('keeps the newest log when a shorter one answers later', async () => {
    const release = git.hold('log maxCount=25');
    await settle(() => { void store().fetchLog('/repo', git.api, 25); });
    git.commits = 2;
    await settle(() => store().fetchLog('/repo', git.api, 50));
    await release();
    expect(at()).toMatchObject({ log: { total: 2 }, logMaxCount: 50, isLoadingLog: false });
  });

  test('that finds nothing new leaves the status object alone', async () => {
    await load(withFiles(file('a.ts')));
    const before = at()?.status;
    await settle(() => store().fetchStatus('/repo', git.api, { silent: true }));
    expect(at()?.status).toBe(before);
    git.status = { ...git.status, mergeInProgress: { head: 'abc', message: '' } };
    await settle(() => store().fetchStatus('/repo', git.api, { silent: true }));
    expect(at()?.status?.mergeInProgress).toEqual({ head: 'abc', message: '' });
  });
});

describe('staging', () => {
  test.each([
    ['stage', ['M', ' '], [' ', 'M']],
    ['stage', ['A', ' '], ['?', '?']],
    ['stage', ['M', ' '], ['M', 'M']],
    ['stage', ['U', 'U'], ['U', 'U']],
    ['unstage', [' ', 'M'], ['M', ' ']],
    ['unstage', [' ', '?'], ['A', ' ']],
    ['unstage', [' ', 'D'], ['D', ' ']],
    ['unstage', ['A', 'U'], ['A', 'U']],
    ['stage', null, [' ', ' ']],
  ] as const)('shows a file %sd as %j at once when it was %j', async (direction, after, [index, working]) => {
    const other = file('other.ts');
    await load({ ...withFiles(file('a.ts', index, working), other), diffStats: { 'a.ts': { insertions: 1, deletions: 2 } } });
    const before = at()!.status!;
    expect(store().moveStatusPathsOptimistically('/repo', [' a.ts '], direction)).toBe(before);
    const now = at()!.status!;
    expect(now.files).toEqual([...(after ? [file('a.ts', ...after)] : []), other]);
    expect(now.files.at(-1)).toBe(before.files[1]);
    expect(now.diffStats).toEqual(before.diffStats);

    store().restoreStatus('/repo', before);
    expect(at()!.status).toBe(before);
  });

  test('the last changed file away leaves a clean folder', async () => {
    await load(withFiles(file('a.ts', ' ', ' ')));
    store().moveStatusPathsOptimistically('/repo', ['a.ts'], 'stage');
    expect(at()!.status).toMatchObject({ files: [], isClean: true });
  });

  test('changes nothing for unknown files or folders', async () => {
    expect(store().moveStatusPathsOptimistically('/repo', ['a.ts'], 'stage')).toBeNull();
    store().restoreStatus('/repo', git.status);
    expect(at()).toBeUndefined();
    await load(withFiles(file('a.ts')));
    const before = at();
    for (const paths of [[], ['b.ts']]) store().moveStatusPathsOptimistically('/repo', paths, 'stage');
    expect(at()).toBe(before);
  });

  test.each([
    ['staging', () => store().moveStatusPathsOptimistically('/repo', ['a.ts'], 'stage')],
    ['a commit', () => store().dropRunningStatus('/repo')],
  ])('during a refresh drops its answer, from before %s, and asks again', async (_change, change) => {
    await load(withFiles(file('a.ts')));
    const release = git.hold('status');
    await settle(() => { void store().fetchStatus('/repo', git.api); });
    change();
    const shown = at()?.status;
    // Otherwise the sync and commit buttons stay off until the next full refresh.
    expect(at()?.isLoadingStatus).toBe(false);
    git.status = withFiles(file('a.ts', 'M', ' '), file('late.ts'));
    let next: Promise<void>;
    await settle(() => { next = store().fetchStatus('/repo', git.api, { silent: true }); });
    expect(git.asked()).toEqual(['status', 'status']);
    await release();
    await settle(() => next);
    expect(at()?.status).toEqual(git.status);
    expect(at()?.status).not.toBe(shown);
  });
});

describe('log queries', () => {
  const query = (options: Parameters<ReturnType<typeof store>['fetchLogQuery']>[2], force = false) => settle(() => store().fetchLogQuery('/repo', git.api, options, { force }));

  test('are kept half a minute each, unless asked for again', async () => {
    expect(await query({ from: 'main', to: 'HEAD', maxCount: 10 })).toMatchObject({ total: 1 });
    await query({ all: true });
    git.commits = 2;
    expect(await query({ from: 'main', to: 'HEAD', maxCount: 10 })).toMatchObject({ total: 1 });
    expect(git.asked()).toEqual(['log maxCount=10 from=main to=HEAD', 'log all=true']);
    expect(await query({ all: true }, true)).toMatchObject({ total: 2 });
    await pass(30 * SECOND);
    expect(await query({ from: 'main', to: 'HEAD', maxCount: 10 })).toMatchObject({ total: 2 });
  });

  test('answer from the cache when Git fails, and with nothing when there is none', async () => {
    await query({ all: true });
    git.broken.add('log');
    expect(await query({ all: true }, true)).toMatchObject({ total: 1 });
    expect(await query({ from: 'main' })).toBeNull();
  });

  test('run side by side, and only the ten newest are kept', async () => {
    const release = git.hold('log');
    const answers = [store().fetchLogQuery('/repo', git.api, { maxCount: 1 }), store().fetchLogQuery('/repo', git.api, { maxCount: 1 }), store().fetchLogQuery('/repo', git.api, { maxCount: 2 })];
    expect(git.asked()).toHaveLength(2);
    await release();
    expect((await Promise.all(answers)).map((log) => log?.total)).toEqual([1, 1, 1]);
    for (let maxCount = 3; maxCount <= 11; maxCount += 1) await query({ maxCount });
    git.asked();
    await query({ maxCount: 2 });
    expect(git.asked()).toEqual([]);
    await query({ maxCount: 1 });
    expect(git.asked()).toEqual(['log maxCount=1']);
  });
});

describe('diffs', () => {
  const cached = (directory = '/repo') => [...at(directory)?.diffCache.keys() ?? []];
  const names = (count: number, prefix = 'f') => Array.from({ length: count }, (_, index) => `${prefix}${index}`);
  const prefetch = (paths: string[], maxFiles?: number) => settle(() => { void store().prefetchDiffs('/repo', git.api, paths, { maxFiles }); });

  test('load ahead once each, two at a time, for changed files that are not huge', async () => {
    await load({ ...withFiles(...names(60).map((path) => file(path)), file('huge')), diffStats: { huge: { insertions: 400, deletions: 101 }, f0: { insertions: 500, deletions: 0 } } });
    const release = git.hold('diff');
    await prefetch(['f0', 'f0', 'huge', 'gone', 'f1', 'f2']);
    expect(git.asked()).toEqual(['diff f0', 'diff f1']);
    await release();
    expect(git.asked()).toEqual(['diff f2']);
    expect(cached()).toEqual(['f0', 'f1', 'f2']);
    await prefetch(['f0', 'f1', 'f3', 'f4'], 1);
    expect(git.asked()).toEqual(['diff f3']);
    await prefetch(names(60));
    expect(git.asked()).toHaveLength(40);
  });

  test('that fail or never answer are left for later', async () => {
    await load(withFiles(file('a'), file('b'), file('c')));
    git.hold('diff a');
    await prefetch(['a', 'b', 'c']);
    expect(cached()).toEqual(['b', 'c']);
    await pass(15 * SECOND);
    git.broken.add('diff');
    store().clearDiffCache('/repo');
    await prefetch(['b']);
    expect(cached()).toEqual([]);
  });

  test('stop loading for a folder left behind or a newer list, and not at all in a hidden window', async () => {
    await load(withFiles(...names(9).map((path) => file(path))));
    for (const supersede of [() => store().setActiveDirectory('/other'), () => prefetch(['f8'])]) {
      store().setActiveDirectory('/repo');
      store().clearDiffCache('/repo');
      const release = git.hold('diff');
      await prefetch(names(5));
      await supersede();
      await release();
      expect(git.asked()).not.toContain('diff f2');
    }
    const page = document;
    setGlobal('document', { hidden: true });
    await prefetch(['f7']);
    setGlobal('document', page);
    expect(git.asked()).toEqual([]);
  });

  test('are forgotten when their file changes, even while loading', async () => {
    const stats = (insertions: number) => ({ a: { insertions: 1, deletions: 0 }, b: { insertions, deletions: 0 } });
    await load({ ...withFiles(file('a'), file('b'), file('c'), file('d')), diffStats: stats(1) });
    await prefetch(['a', 'b', 'c', 'd']);
    // Edited further, staged, and committed.
    await load({ ...withFiles(file('a'), file('b'), file('c', 'M', ' ')), diffStats: stats(2) });
    expect(cached()).toEqual(['a']);

    const release = git.hold('diff');
    await prefetch(['b']);
    store().clearDiffCache('/repo', ['b']);
    await release();
    expect(cached()).toEqual(['a']);
    store().clearDiffCache('/repo');
    expect(cached()).toEqual([]);
  });

  test('keep 30 per folder, 200 in all, and 20 MB, dropping the oldest', async () => {
    const write = async (directory: string, path: string, size = 1) => {
      await pass(1);
      store().setDiff(directory, path, { original: 'x'.repeat(size), modified: '' });
    };
    for (const path of names(30)) await write('/repo', path);
    await write('/repo', 'f0');
    await write('/repo', 'last');
    expect(cached()).toEqual([...names(30).slice(2), 'f0', 'last']);

    for (const directory of names(6, '/other')) for (const path of names(30)) await write(directory, path);
    expect(cached()).toHaveLength(20);

    const MB = 1024 * 1024;
    await write('/big', 'half', 11 * MB);
    await write('/big', 'too big', 20 * MB + 1);
    expect(cached('/big')).toEqual(['half']);
    await write('/big', 'other half', 11 * MB);
    expect(cached('/big')).toEqual(['other half']);
    expect(cached()).toEqual([]);
  });
});

describe('another server', () => {
  test('gets none of the last one\'s answers, but its own branches from last time', async () => {
    const release = [git.hold('status'), git.hold('log')];
    await settle(() => store().fetchBranches('/repo', git.api));
    await settle(() => { void store().fetchStatus('/repo', git.api); void store().fetchLogQuery('/repo', git.api, { all: true }); });
    store().resetForRuntimeSwitch('other');
    expect([store().directories.size, store().runtimeKey]).toEqual([0, 'other']);
    store().setDiff('/repo', 'a.ts', { original: '', modified: '' }, getRuntimeKey());
    store().setDiff('/repo', 'b.ts', { original: '', modified: '' }, 'other');
    expect([...at()!.diffCache.keys()]).toEqual(['b.ts']);
    store().resetForRuntimeSwitch(getRuntimeKey());
    for (const open of release) await open();
    expect(at()).toMatchObject({ isGitRepo: true, branches: { all: ['main'] }, status: null, lastBranchesFetch: 0, isLoadingStatus: false });
    expect(at()?.logQueryCache.size).toBe(0);
    expect(at()?.diffCache.size).toBe(0);
  });

  test.each(['check', 'status', 'branches', 'log', 'remotes'])('is not shown a late answer to %s', async (name) => {
    const release = git.hold(name);
    await settle(() => { void store().ensureAll('/repo', git.api); });
    store().resetForRuntimeSwitch('other');
    await release();
    expect(at()).toBeUndefined();
    expect(at('')).toBeUndefined();
    store().resetForRuntimeSwitch(getRuntimeKey());
    expect(at()?.branches?.all).toEqual(name === 'log' || name === 'remotes' ? ['main'] : undefined);
  });

  test('has the branches of its fifty latest folders, whatever else is saved', async () => {
    for (const saved of ['{broken', '{"version":1,"runtimes":{}}', '{"version":2}']) {
      localStorage.setItem('oc.gitBranchCache.v2', saved);
      store().resetForRuntimeSwitch(getRuntimeKey());
      expect(store().directories.size).toBe(0);
    }
    for (let index = 0; index <= 50; index += 1) {
      await pass(1);
      await store().fetchBranches(`/repo${index}`, git.api);
    }
    await settle();
    store().resetForRuntimeSwitch(getRuntimeKey());
    expect(store().directories.size).toBe(50);
    expect(at('/repo0')).toBeUndefined();
  });
});

describe('what components read', () => {
  test('is empty until a folder has loaded', async () => {
    const read = () => [gitStore.useGitStatus('/repo'), gitStore.useGitBranchLabel('/repo'), gitStore.useIsGitRepo('/repo'), gitStore.useGitLoadingStatus('/repo'), gitStore.useGitBranches(null)];
    const hook = await mountHook(read, undefined);
    expect(hook.current).toEqual([null, null, null, false, null]);
    await load({ ...git.status, current: ' feature ' });
    expect(hook.current).toEqual([git.status, 'feature', true, false, null]);
  });

  test('about many folders stays the same object until a branch changes', async () => {
    const directories = ['/a', '/b'];
    const hook = await mountHook(() => ({
      branches: gitStore.useGitAllBranches(), off: gitStore.useGitAllBranches(false), states: gitStore.useGitRepoStatusMap(directories),
    }), undefined);
    expect(hook.current.states.get('/b')).toEqual({ isGitRepo: null, branch: null });
    await load(git.status, '/a');
    await load({ ...git.status, current: 'dev' }, '/b');
    await settle(130);
    const before = hook.current;
    expect([...before.branches]).toEqual([['/a', 'main'], ['/b', 'dev']]);
    expect(before.states.get('/b')).toEqual({ isGitRepo: true, branch: 'dev' });
    await load({ ...git.status, ahead: 3 }, '/b');
    await settle(130);
    expect(hook.current.branches).toBe(before.branches);
    expect(hook.current.states).toBe(before.states);
    expect(hook.current.off.size).toBe(0);
  });
});
