import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  checkoutBranch,
  checkoutCommit,
  cherryPick,
  commit,
  continueMerge,
  continueRebase,
  createWorktree,
  getBranches,
  getCommitFiles,
  getConflictDetails,
  getDiff,
  getFileDiff,
  getRangeDiff,
  getRemotes,
  getStatus,
  getWorktreeBootstrapStatus,
  getWorktrees,
  initRepository,
  isGitRepository,
  merge,
  rebase,
  removeWorktree,
  resetToCommit,
  resolveBaseRefForLog,
  resolveDiffSource,
  revertCommit,
  stageFiles,
  unstageFiles,
} from './index.js';
import { populateWorktreeWithLockRecovery } from './worktree-setup.js';

// Every case runs real Git, which a busy machine can make slow.
vi.setConfig({ testTimeout: 30_000 });

const folders = [];
const folder = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-git-service-')));
  folders.push(dir);
  return dir;
};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A real repository with one commit of `files`, and short ways to change and read it. */
const repository = (files = { 'README.md': '# Test\n' }, dir = folder()) => {
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (changes) => {
    for (const [name, content] of Object.entries(changes)) fs.writeFileSync(path.join(dir, name), content);
  };
  const commit = (changes) => {
    write(changes);
    git('add', '-A');
    git('commit', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  const first = files ? commit(files) : null;
  return { dir, git, write, commit, first, read: (name) => fs.readFileSync(path.join(dir, name), 'utf8') };
};

describe('resolveBaseRefForLog', () => {
  it.each([
    ['main', ['main', 'refs/remotes/origin/main'], 'main'],
    ['main', ['refs/remotes/origin/main'], 'origin/main'],
    ['gone', [], 'gone'],
    [undefined, ['main'], undefined],
    ['   ', ['main'], undefined],
  ])('%s with %j is %s', async (from, refs, expected) => {
    expect(await resolveBaseRefForLog(from, async (ref) => refs.includes(ref))).toBe(expected);
  });
});

describe('diffs and the index', () => {
  const file = (first, last) => [first, ...Array.from({ length: 18 }, (_, index) => `line${index + 2}`), last, ''].join('\n');
  const original = file('line1', 'line20');
  const edited = file('TOP', 'BOTTOM');

  it('refuses to stage or unstage a path outside the repository', async () => {
    for (const run of [stageFiles, unstageFiles]) await expect(run('/repo', ['../secret.txt'])).rejects.toThrow('Path is outside repository: ../secret.txt');
  });

  it('shows staged, unstaged, or all changes, by source', async () => {
    const repo = repository({ 'file.txt': original });
    repo.write({ 'file.txt': file('TOP', 'line20') });
    repo.git('add', '-A');
    const added = async (options) => (await getDiff(repo.dir, { path: 'file.txt', ...options })).split('\n').filter((line) => /^\+[^+]/.test(line));
    expect(await added({})).toEqual([]);
    repo.write({ 'file.txt': edited });
    expect(await added({ source: 'unstaged' })).toEqual(['+BOTTOM']);
    expect(await added({ source: 'staged' })).toEqual(['+TOP']);
    expect(await added({ staged: true })).toEqual(['+TOP']);
    expect(await added({ source: 'head' })).toEqual(['+TOP', '+BOTTOM']);
    await expect(added({ source: 'bogus' })).rejects.toThrow('Invalid diff source');
    // A repeated query key must not fall back to another source.
    expect(() => resolveDiffSource({ source: ['head', 'staged'] })).toThrow('Invalid diff source');
  });

  it('shows new, untracked, and deleted files whole', async () => {
    const repo = repository({ 'file.txt': original });
    // autocrlf makes git warn on stderr about an LF file (#308).
    repo.git('config', 'core.autocrlf', 'true');
    repo.write({ 'new.txt': 'first\n', 'untracked.txt': 'hello\n' });
    repo.git('add', 'new.txt');
    repo.write({ 'new.txt': 'first\nsecond\n' });
    fs.rmSync(path.join(repo.dir, 'file.txt'));
    const diff = (name, source = 'head') => getDiff(repo.dir, { path: name, source });
    expect(await diff('new.txt')).toMatch(/new file mode[^]*\+first\n\+second/);
    for (const source of ['head', 'unstaged']) {
      const untracked = await diff('untracked.txt', source);
      expect(untracked).toMatch(/new file mode[^]*\+hello/);
      expect(untracked).not.toContain('warning:');
    }
    expect(await diff('file.txt')).toMatch(/deleted file mode[^]*-line1/);
  });

  it('compares with nothing before the first commit', async () => {
    const repo = repository(null);
    repo.write({ 'file.txt': 'staged\n' });
    repo.git('add', '-A');
    repo.write({ 'file.txt': 'staged\nedited\n' });
    expect(await getDiff(repo.dir, { path: 'file.txt', source: 'head' })).toMatch(/\+staged\n\+edited/);
  });

  it.skipIf(process.platform === 'win32')('shows a symlink to a folder as a link', async () => {
    const repo = repository();
    fs.mkdirSync(path.join(repo.dir, 'source'));
    fs.symlinkSync('source', path.join(repo.dir, 'linked'));
    expect(await getDiff(repo.dir, { path: 'linked' })).toMatch(/new file mode 120000[^]*\+source/);
    expect(await getFileDiff(repo.dir, { path: 'linked' })).toMatchObject({ original: '', modified: 'source', isBinary: false });
  });
});

describe('repositories and status', () => {
  it('reads the folder it is given, not the one the server runs in', async () => {
    const parent = repository();
    fs.mkdirSync(path.join(parent.dir, 'nested'));
    const nested = repository({ 'nested.txt': 'nested\n' }, path.join(parent.dir, 'nested'));
    nested.git('checkout', '-b', 'feature');
    const plain = folder();
    const previous = process.cwd();
    for (const cwd of [plain, parent.dir]) {
      process.chdir(cwd);
      try {
        await expect(getStatus(nested.dir)).resolves.toMatchObject({ current: 'feature', isClean: true });
        await expect(getStatus(parent.dir)).resolves.toMatchObject({ current: 'main', isClean: false });
        await expect(getStatus(plain)).rejects.toThrow(/not a git repository/i);
        expect(await Promise.all([parent.dir, plain].map(isGitRepository))).toEqual([true, false]);
      } finally {
        process.chdir(previous);
      }
    }
    expect(await getRemotes(plain)).toEqual([]);
  });

  it('counts the changed lines of renamed and non-ASCII files under the names it lists', async () => {
    const { dir, git, write } = repository({ 'old.txt': 'a\nb\nc\nd\ne\nf\n', 'café.txt': 'one\n' });
    git('mv', 'old.txt', 'new.txt');
    write({ 'new.txt': 'a\nb\nc\nd\ne\nf\ng\n', 'café.txt': 'one\ntwo\n' });
    git('add', '-A');
    const { files, diffStats } = await getStatus(dir);
    expect(files.map((file) => file.path).sort()).toEqual(['café.txt', 'new.txt']);
    expect(diffStats).toEqual({ 'café.txt': { insertions: 1, deletions: 0 }, 'new.txt': { insertions: 1, deletions: 0 } });
  });

  it.skipIf(process.platform === 'win32')('names files as they are, spaces at the ends included, and changes only those', async () => {
    const { dir, git, write } = repository({ 'a.txt': 'one\n', ' a.txt': 'one\n', 'a.txt ': 'one\n', 'old': 'a\nb\nc\n' });
    write({ ' a.txt': 'two\n', 'a.txt ': 'one\ntwo\n', ' new ': 'n\n' });
    git('mv', 'old', 'é => new ');
    const listed = async () => (await getStatus(dir)).files.map((file) => `${file.index}${file.working_dir} ${file.path}|`).sort();
    expect(await listed()).toEqual([' M  a.txt|', ' M a.txt |', '??  new |', 'R  é => new |']);
    expect((await getStatus(dir)).diffStats).toEqual({
      ' a.txt': { insertions: 1, deletions: 1 }, 'a.txt ': { insertions: 1, deletions: 0 }, ' new ': { insertions: 1, deletions: 0 }, 'é => new ': { insertions: 0, deletions: 0 },
    });
    await stageFiles(dir, [' a.txt', ' new ']);
    expect(await listed()).toEqual([' M a.txt |', 'A   new |', 'M   a.txt|', 'R  é => new |']);
    await unstageFiles(dir, [' new ']);
    await commit(dir, 'spaces', { files: ['a.txt ', 'é => new '], stageFiles: ['a.txt '] });
    expect(await listed()).toEqual(['??  new |', 'M   a.txt|']);
    expect((await getCommitFiles(dir, 'HEAD')).files).toEqual([
      { path: 'a.txt ', changeType: 'M', insertions: 1, deletions: 0, isBinary: false },
      { path: 'old => é => new ', changeType: 'R', insertions: 0, deletions: 0, isBinary: false },
    ]);
  });

  it('makes a folder a repository, even inside another one, and leaves an existing one alone', async () => {
    const parent = folder();
    const child = path.join(parent, 'child');
    fs.mkdirSync(child);
    for (const dir of [parent, child]) {
      expect(await initRepository(dir)).toEqual({ created: true });
      expect(fs.existsSync(path.join(dir, '.git'))).toBe(true);
      expect(await initRepository(dir)).toEqual({ created: false });
    }
    const file = path.join(parent, 'notes.txt');
    fs.writeFileSync(file, 'x');
    await expect(initRepository(path.join(parent, 'missing'))).rejects.toThrow('Folder does not exist');
    await expect(initRepository(file)).rejects.toThrow('Path is not a folder');
  });
});

describe('worktrees', () => {
  let dataDir;
  let repo;
  beforeEach(() => {
    dataDir = folder();
    vi.stubEnv('PICHAMBER_DATA_DIR', dataDir);
    repo = repository();
  });
  const idFile = () => path.join(repo.dir, '.git', 'pichamber');
  const create = (name, options) => createWorktree(repo.dir, { mode: 'new', branchName: `feature/${name}`, worktreeName: name, returnAfterDirectoryCreated: true, ...options });
  const settled = (created, phase = 'setup-ready') => vi.waitFor(async () => {
    const status = await getWorktreeBootstrapStatus(created.path);
    expect(status).toMatchObject({ status: 'ready', phase, error: null });
  }, { timeout: 5_000 });
  const script = (name, code) => {
    const file = path.join(dataDir, `${name}.cjs`);
    fs.writeFileSync(file, code);
    return `${JSON.stringify(process.execPath)} ${JSON.stringify(file)}`;
  };
  const appears = (file) => vi.waitFor(() => expect(fs.existsSync(file)).toBe(true), { timeout: 5_000 });

  it('are listed from any checkout', async () => {
    const linked = path.join(folder(), 'linked');
    repo.git('worktree', 'add', '-b', 'feature/test', linked, 'HEAD');
    expect(await getWorktrees(linked)).toEqual([
      expect.objectContaining({ path: repo.dir, branch: 'main', isPrimary: true, detached: false }),
      expect.objectContaining({ path: linked, branch: 'feature/test', isPrimary: false, detached: false, locked: false, prunable: false }),
    ]);
  });

  it.skipIf(process.platform === 'win32').each([
    ['their jj workspace', { jjNames: true }, (linked) => [['old', null], ['default', repo.dir], ['my review', linked]], 'my review'],
    ['their folder when jj fails', { jjNames: true }, () => null, 'linked'],
    ['their folder unless jj is asked', undefined, (linked) => [['my review', linked]], 'linked'],
  ])('are named after %s', async (_, options, workspaces, name) => {
    const linked = path.join(folder(), 'linked');
    repo.git('worktree', 'add', '--detach', linked, 'HEAD');
    // Where jj leaves a workspace that has no commit yet.
    repo.git('-C', linked, 'symbolic-ref', 'HEAD', 'refs/jj/root');
    fs.mkdirSync(path.join(repo.dir, '.jj'));
    const bin = folder();
    const answer = workspaces(linked)?.map((workspace) => JSON.stringify(workspace)).join('\n');
    fs.writeFileSync(path.join(bin, 'answer'), answer ?? '');
    // Like jj, it knows the repository by -R; it refuses to answer when it would record the user's edits.
    fs.writeFileSync(path.join(bin, 'jj'), `#!/bin/sh
case "$*" in "-R ${repo.dir} --ignore-working-copy "*) ;; *) exit 1 ;; esac
${answer ? `cat "${path.join(bin, 'answer')}"` : 'exit 1'}
`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
    expect(await getWorktrees(repo.dir, options)).toEqual([
      expect.objectContaining({ name: path.basename(repo.dir), isPrimary: true }),
      expect.objectContaining({ name, path: linked, branch: null, detached: true }),
    ]);
  });

  describe('are filed under an id the project cannot choose', () => {
    const under = (id) => path.join(dataDir, 'worktree', id);
    const remember = (content) => {
      const record = path.join(dataDir, 'pi', 'sandbox', 'worktree-ids.json');
      fs.mkdirSync(path.dirname(record), { recursive: true });
      fs.writeFileSync(record, content);
    };

    it('its first commit, when the id file points out of the data folder', async () => {
      fs.writeFileSync(idFile(), '../../escape');
      const created = await create('id-check');
      expect(path.dirname(created.path)).toBe(under(repo.first));
      expect(fs.existsSync(path.join(dataDir, 'escape'))).toBe(false);
      expect(fs.readFileSync(idFile(), 'utf8')).toBe(repo.first);
      await settled(created);
    });

    it.skipIf(process.platform === 'win32')('without following a symlink planted at the id file', async () => {
      const victim = path.join(folder(), 'victim.txt');
      fs.writeFileSync(victim, 'untouched');
      fs.symlinkSync(victim, idFile());
      await settled(await create('link-check'));
      expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');
      expect(fs.lstatSync(idFile()).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(idFile(), 'utf8')).toBe(repo.first);
      expect(fs.readdirSync(path.join(repo.dir, '.git')).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    });

    it('not the one a sandboxed clone of the same repository holds', async () => {
      remember(JSON.stringify({ version: 1, projects: { '/code/other-clone': repo.first } }));
      const created = await create('own-folder');
      expect(fs.existsSync(under(repo.first))).toBe(false);
      expect(path.dirname(path.dirname(created.path))).toBe(path.join(dataDir, 'worktree'));
      await settled(created);
    });

    it('the remembered one for a sandboxed project, and none when that record cannot be read', async () => {
      const claimed = 'd'.repeat(40);
      remember(JSON.stringify({ version: 1, projects: { [repo.dir]: 'c'.repeat(40) } }));
      fs.writeFileSync(idFile(), claimed);
      const created = await create('remembered');
      expect(path.dirname(created.path)).toBe(under('c'.repeat(40)));
      await settled(created);
      remember('{');
      await expect(create('unreadable')).rejects.toThrow();
      expect(fs.existsSync(under(claimed))).toBe(false);
    });
  });

  it('report each step of being set up', async () => {
    expect(await getWorktreeBootstrapStatus(path.join(dataDir, 'unknown'))).toMatchObject({ status: 'ready', phase: 'setup-ready', error: null });
    const started = path.join(dataDir, 'started');
    const finish = path.join(dataDir, 'finish');
    const created = await create('phases', {
      startCommand: script('phases', `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(started)}, ''); const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(finish)})) clearInterval(timer); }, 10);`),
    });
    expect(created.bootstrapStatus).toMatchObject({ status: 'pending', phase: 'directory-created', error: null });
    await appears(started);
    expect(await getWorktreeBootstrapStatus(created.path)).toMatchObject({ status: 'pending', phase: 'git-ready', error: null });
    // Removing it now waits for that work, or the setup would write into a deleted folder.
    let removed = false;
    const removal = removeWorktree(repo.dir, { directory: created.path }).then(() => { removed = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect([removed, fs.existsSync(created.path)]).toEqual([false, true]);
    fs.writeFileSync(finish, '');
    await removal;
    expect(fs.existsSync(created.path)).toBe(false);
    await settled(created);
  });

  it('report a setup command that failed', async () => {
    const created = await create('failure', { startCommand: script('failure', 'process.exitCode = 1;') });
    await vi.waitFor(async () => expect(await getWorktreeBootstrapStatus(created.path)).toMatchObject({ status: 'failed', phase: 'git-ready', error: 'Worktree setup command failed' }), { timeout: 5_000 });
  });

  it.skipIf(process.platform === 'win32').each([
    ['runs, with Git\'s own arguments', 0o755, 0, true],
    ['runs from a folder the repository names', 0o755, 0, true, '.husky'],
    ['is not run when it is not executable', 0o644, 0, false],
    ['may fail without failing the worktree', 0o755, 1, true],
  ])('post-checkout hook %s', async (_what, mode, exit, runs, hooks = '.git/hooks') => {
    const log = path.join(dataDir, 'hook.log');
    const code = `#!/bin/sh\nprintf '%s|%s|%s|%s' "$1" "$2" "$3" "$(pwd -P)" > ${JSON.stringify(log)}\nexit ${exit}\n`;
    fs.mkdirSync(path.join(repo.dir, hooks), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, hooks, 'post-checkout'), code, { mode });
    if (hooks !== '.git/hooks') {
      repo.git('config', 'core.hooksPath', hooks);
      repo.git('add', '-A');
      repo.git('commit', '-m', 'hooks');
    }
    const created = await create('hook');
    await settled(created);
    expect(fs.existsSync(log) && fs.readFileSync(log, 'utf8')).toBe(runs && ['0'.repeat(40), repo.git('rev-parse', 'HEAD'), '1', created.path].join('|'));
  });

  it('are populated despite a lock an earlier Git left behind', async () => {
    const linked = path.join(folder(), 'linked');
    repo.git('worktree', 'add', '--no-checkout', '-b', 'feature/stale-lock', linked, 'HEAD');
    const lock = path.join(repo.dir, '.git', 'worktrees', 'linked', 'index.lock');
    fs.writeFileSync(lock, 'stale');
    await populateWorktreeWithLockRecovery(linked);
    expect(fs.existsSync(lock)).toBe(false);
    expect(fs.readFileSync(path.join(linked, 'README.md'), 'utf8')).toBe('# Test\n');
  });

  it('are not created for a branch checked out elsewhere', async () => {
    const linked = path.join(folder(), 'linked');
    repo.git('worktree', 'add', '-b', 'feature/in-use', linked, 'HEAD');
    await expect(create('in-use', { mode: 'existing', existingBranch: 'feature/in-use' })).rejects.toThrow(`Branch is already checked out in ${linked}`);
    expect(fs.existsSync(path.join(dataDir, 'worktree', repo.first, 'in-use'))).toBe(false);
  });

  it('are removed only when Git owns them and nothing would be lost', async () => {
    const stranger = folder();
    fs.writeFileSync(path.join(stranger, 'canary.txt'), 'x');
    await expect(removeWorktree(repo.dir, { directory: stranger })).rejects.toThrow('Git worktree was not found');
    expect(fs.existsSync(path.join(stranger, 'canary.txt'))).toBe(true);

    const linked = path.join(folder(), 'linked');
    repo.git('worktree', 'add', '-b', 'feature/dirty', linked, 'main');
    fs.writeFileSync(path.join(linked, 'uncommitted.txt'), 'do not lose this');
    await expect(removeWorktree(repo.dir, { directory: linked })).rejects.toThrow();
    expect(fs.existsSync(linked)).toBe(true);
    expect(await removeWorktree(repo.dir, { directory: linked, force: true })).toBe(true);
    expect(fs.existsSync(linked)).toBe(false);
  });
});

describe('commits', () => {
  const lines = (...middle) => ['line1', ...middle, 'line9', ''].join('\n');
  const head = (repo) => repo.git('rev-parse', 'HEAD');

  it('checks out a commit', async () => {
    const repo = repository();
    repo.commit({ 'README.md': 'second\n' });
    expect(await checkoutCommit(repo.dir, repo.first)).toEqual({ success: true });
    expect([head(repo), repo.git('branch', '--show-current')]).toEqual([repo.first, '']);
  });

  it('cherry-picks and reverts, or names the files in conflict', async () => {
    const repo = repository({ 'file.txt': lines('a') });
    repo.git('checkout', '-b', 'feature');
    const added = repo.commit({ 'file.txt': lines('a', 'b') });
    repo.git('checkout', 'main');
    expect(await cherryPick(repo.dir, added)).toEqual({ success: true, conflict: false });
    expect(repo.read('file.txt')).toBe(lines('a', 'b'));
    expect(await revertCommit(repo.dir, head(repo))).toEqual({ success: true, conflict: false });
    expect([repo.read('file.txt'), repo.git('diff', '--cached', '--name-only')]).toEqual([lines('a'), 'file.txt']);

    for (const [run, other] of [[cherryPick, 'feature'], [revertCommit, 'main~1']]) {
      const conflicted = repository({ 'file.txt': lines('a') });
      conflicted.git('branch', 'feature');
      if (run === cherryPick) conflicted.git('checkout', 'feature');
      conflicted.commit({ 'file.txt': lines('theirs') });
      if (run === cherryPick) conflicted.git('checkout', 'main');
      conflicted.commit({ 'file.txt': lines('ours') });
      expect(await run(conflicted.dir, conflicted.git('rev-parse', other))).toMatchObject({ success: false, conflict: true, conflictFiles: ['file.txt'] });
    }
  });

  it.each([
    ['soft', 'second\n', 'M  README.md'],
    ['mixed', 'second\n', ' M README.md'],
    ['hard', '# Test\n', ''],
  ])('%s reset keeps what it should', async (mode, content, status) => {
    const repo = repository();
    repo.commit({ 'README.md': 'second\n' });
    expect(await resetToCommit(repo.dir, repo.first, mode)).toEqual({ success: true });
    expect([head(repo), repo.read('README.md')]).toEqual([repo.first, content]);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: repo.dir, encoding: 'utf8' }).trimEnd()).toBe(status);
  });

  it.each([
    ['merge', (dir) => merge(dir, { branch: 'feature' }), continueMerge],
    ['rebase', (dir) => rebase(dir, { onto: 'feature' }), continueRebase],
  ])('stops a %s on a conflict and continues it once it is resolved', async (operation, start, resume) => {
    const repo = repository({ 'file.txt': lines('a') });
    repo.git('branch', 'feature');
    repo.commit({ 'file.txt': lines('ours') });
    repo.git('checkout', 'feature');
    const theirs = repo.commit({ 'file.txt': lines('theirs') });
    repo.git('checkout', 'main');
    const stopped = { success: false, conflict: true, conflictFiles: ['file.txt'] };
    expect(await start(repo.dir)).toEqual(stopped);
    expect(await getConflictDetails(repo.dir)).toMatchObject({ operation, unmergedFiles: ['file.txt'], headInfo: expect.stringContaining(`${operation.toUpperCase()}_HEAD: `) });
    expect(await resume(repo.dir)).toEqual(stopped);
    repo.write({ 'file.txt': lines('both') });
    repo.git('add', '-A');
    expect(await resume(repo.dir)).toEqual({ success: true, conflict: false });
    expect(await getStatus(repo.dir)).toMatchObject({ isClean: true, current: 'main', mergeInProgress: null, rebaseInProgress: null });
    expect(repo.git('merge-base', 'HEAD', theirs)).toBe(theirs);
  });

  it('hard resets over uncommitted changes only when forced', async () => {
    const repo = repository();
    repo.commit({ 'README.md': 'second\n' });
    repo.write({ 'README.md': 'dirty\n' });
    await expect(resetToCommit(repo.dir, repo.first, 'hard')).rejects.toThrow('Cannot hard reset: uncommitted changes in working tree');
    expect(repo.read('README.md')).toBe('dirty\n');
    expect(await resetToCommit(repo.dir, repo.first, 'hard', true)).toEqual({ success: true });
    expect(repo.read('README.md')).toBe('# Test\n');
  });

  it.each([['checkoutCommit', checkoutCommit], ['cherryPick', cherryPick], ['revertCommit', revertCommit], ['resetToCommit', (dir, hash) => resetToCommit(dir, hash, 'soft')]])(
    '%s takes only a commit hash, never an option or a ref',
    async (_name, run) => {
      const repo = repository();
      for (const hash of ['--hard', 'HEAD', 'invalidhash123']) await expect(run(repo.dir, hash)).rejects.toThrow('Invalid commit hash');
      // Well formed but unknown: Git answers, not the check.
      await expect(run(repo.dir, 'deadbeef'.repeat(5))).rejects.not.toThrow('Invalid commit hash');
      expect(head(repo)).toBe(repo.first);
    },
  );
});

describe('branches', () => {
  const twoBranches = () => {
    const repo = repository({ 'tracked.txt': 'main\n' });
    repo.git('checkout', '-b', 'feature');
    repo.commit({ 'tracked.txt': 'feature\n' });
    repo.git('checkout', 'main');
    return repo;
  };

  it('switches to a local branch and says where it was', async () => {
    const repo = twoBranches();
    expect(await checkoutBranch(repo.dir, 'feature', { expectedCurrent: 'main', localOnly: true }))
      .toMatchObject({ success: true, branch: 'feature', previousBranch: 'main', currentBranch: 'feature' });
    expect(repo.git('branch', '--show-current')).toBe('feature');
  });

  it.each([
    ['BRANCH_CHANGED', 'feature', 'release', 'main\n'],
    ['BRANCH_NOT_FOUND', 'origin/feature', 'main', 'main\n'],
    ['CHECKOUT_FAILED', 'feature', 'main', 'uncommitted\n'],
  ])('answers %s and changes nothing', async (code, branch, expectedCurrent, content) => {
    const repo = twoBranches();
    repo.write({ 'tracked.txt': content });
    await expect(checkoutBranch(repo.dir, branch, { expectedCurrent, localOnly: true })).rejects.toMatchObject({ code, statusCode: 409, currentBranch: 'main' });
    expect([repo.git('branch', '--show-current'), repo.read('tracked.txt')]).toEqual(['main', content]);
  });

  // `next` locally; the remote publishes `react`, not one of the usual default names.
  const withRemote = (name) => {
    const remote = folder();
    execFileSync('git', ['init', '--bare', '--initial-branch=react'], { cwd: remote, stdio: 'ignore' });
    const repo = repository();
    repo.git('checkout', '-b', 'next');
    repo.git('remote', 'add', name, remote);
    repo.git('push', name, 'HEAD:react');
    repo.git('fetch', name);
    repo.git('remote', 'set-head', name, '--auto');
    return { ...repo, remote };
  };

  it('names the remote\'s default branch, asking the remote when it is not recorded', async () => {
    const repo = withRemote('origin');
    for (const forget of [false, true]) {
      if (forget) repo.git('remote', 'set-head', 'origin', '--delete');
      expect(await getBranches(repo.dir)).toMatchObject({ defaultBranches: { origin: 'react' } });
    }
    // "We could not ask" is not "the branch is gone".
    fs.rmSync(repo.remote, { recursive: true });
    expect((await getBranches(repo.dir)).all).toContain('remotes/origin/react');
  });

  it('compares with a base that exists only on a remote not called origin', async () => {
    const repo = withRemote('upstream');
    repo.commit({ 'feature.txt': 'work\n' });
    expect(await getRangeDiff(repo.dir, { base: 'react', head: 'next' })).toContain('feature.txt');
  });
});
