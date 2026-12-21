import { spawn as realSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { afterTest, request, serve } from '../http.test-kit.js';
import { mintOutsideFileGrant, registerFsRoutes } from './routes.js';

const REVISION = 'x-pichamber-file-revision';

let root;
let outside;
beforeEach(async () => {
  const temp = await fsPromises.realpath(await fsPromises.mkdtemp(path.join(os.tmpdir(), 'fs-routes-')));
  [root, outside] = [path.join(temp, 'project'), path.join(temp, 'outside')];
  for (const dir of [root, outside]) await fsPromises.mkdir(dir);
  // Refusals and failures are logged; keep them out of the test output.
  for (const level of ['warn', 'error']) vi.spyOn(console, level).mockImplementation(() => {});
  afterTest(() => fsPromises.rm(temp, { recursive: true, force: true }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const at = (name) => path.join(root, name);
const write = async (files) => {
  for (const [name, content] of Object.entries(files)) {
    await fsPromises.mkdir(path.dirname(at(name)), { recursive: true });
    await fsPromises.writeFile(at(name), content);
  }
};
const read = (name) => fsPromises.readFile(at(name), 'utf8').catch(() => null);

/** A child process the test drives: `run(child, options)` decides what it does. */
const fakeSpawn = (run) => vi.fn((_command, _args, options) => {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(), unref: vi.fn() });
  queueMicrotask(() => run(child, options));
  return child;
});
const exits = (stdout = '', code = 0) => (child) => {
  if (stdout) child.stdout.emit('data', Buffer.from(stdout));
  child.emit('close', code, null);
};

/** The real routes over a real project folder. `get` and `post` take a path below /api/fs. */
const start = async (overrides = {}) => {
  const app = express();
  app.use(express.json());
  registerFsRoutes(app, {
    os: { homedir: () => outside },
    path,
    fsPromises,
    spawn: realSpawn,
    crypto: globalThis.crypto,
    normalizeDirectoryPath: (value) => value,
    resolveProjectDirectory: async () => ({ directory: root }),
    buildAugmentedPath: (value) => value,
    resolveGitBinaryForSpawn: () => 'git',
    pichamberUserConfigRoot: path.join(outside, '.config'),
    ...overrides,
  });
  const origin = await serve(app);
  return {
    get: (route, query = {}) => request(`${origin}/api/fs/${route}?${new URLSearchParams(query)}`),
    post: (route, body) => request(`${origin}/api/fs/${route}`, { method: 'POST', body }),
  };
};

describe('saving a file', () => {
  const save = (api, body, name = 'a.txt') => api.post('write', { path: at(name), ...body });
  const revisionOf = async (api, name = 'a.txt') => (await api.get('read', { path: at(name) })).header(REVISION);

  it('writes exact bytes, keeps the file\'s mode, and leaves nothing behind', async () => {
    await write({ 'a.txt': 'one\r\n' });
    await fsPromises.chmod(at('a.txt'), 0o600);
    const api = await start();
    expect(await save(api, { content: 'a\r\nb\r\n' })).toMatchObject({ status: 200, body: { success: true, path: at('a.txt'), revision: await revisionOf(api) } });
    expect(await read('a.txt')).toBe('a\r\nb\r\n');
    if (process.platform !== 'win32') expect((await fsPromises.stat(at('a.txt'))).mode & 0o777).toBe(0o600);
    expect((await save(api, { content: 'x' }, 'new/deep.txt')).status).toBe(200);
    expect([await read('new/deep.txt'), (await fsPromises.readdir(root)).sort()]).toEqual(['x', ['a.txt', 'new']]);
  });

  it('does not touch a file that already has the content, whatever revision is sent', async () => {
    await write({ 'a.txt': 'same' });
    const api = await start();
    const before = await fsPromises.stat(at('a.txt'));
    for (const expectedRevision of [undefined, null, `v1:1:1:${'a'.repeat(64)}`]) {
      expect((await save(api, { content: 'same', expectedRevision })).body).toEqual({ success: true, path: at('a.txt'), noop: true, revision: await revisionOf(api) });
    }
    expect((await fsPromises.stat(at('a.txt'))).ino).toBe(before.ino);
  });

  it('refuses a save based on an older version, unless told to overwrite', async () => {
    await write({ 'a.txt': 'v1' });
    const api = await start();
    const expectedRevision = await revisionOf(api);
    const conflict = (exists, currentRevision) => ({ status: 409, body: { reason: 'file-revision-conflict', exists, currentRevision } });
    await write({ 'a.txt': 'changed elsewhere' });
    expect(await save(api, { content: 'mine', expectedRevision })).toMatchObject(conflict(true, await revisionOf(api)));
    await fsPromises.rm(at('a.txt'));
    expect(await save(api, { content: 'mine', expectedRevision })).toMatchObject(conflict(false, null));
    expect(await read('a.txt')).toBeNull();
    expect((await save(api, { content: 'mine', expectedRevision, overwrite: true })).status).toBe(200);
    expect((await save(api, { content: 'forced', expectedRevision, overwrite: true })).status).toBe(200);
    expect(await read('a.txt')).toBe('forced');
    expect((await save(api, { content: 'x', expectedRevision: 7 })).status).toBe(400);
  });

  // A symlink is another name for the same file, so it takes the same turn.
  it.skipIf(process.platform === 'win32').each([
    ['by one name', 'a.txt', 'a.txt'],
    ['through a link and its target', 'link-1', 'a.txt'],
    ['through two links', 'link-1', 'link-2'],
    ['through a linked folder', 'folder/a.txt', 'a.txt'],
  ])('lets one of two simultaneous saves win %s', async (_how, first, second) => {
    await write({ 'a.txt': 'base' });
    for (const link of ['link-1', 'link-2']) await fsPromises.symlink(at('a.txt'), at(link));
    await fsPromises.symlink(root, at('folder'));
    const api = await start();
    const race = async (expectedRevision) => {
      const answers = await Promise.all([[first, 'one'], [second, 'two']].map(([name, content]) => save(api, { content, expectedRevision }, name)));
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
      expect(answers.find((answer) => answer.status === 409).body).toMatchObject({ reason: 'file-revision-conflict', exists: true });
      expect(await read('a.txt')).toBe(answers[0].status === 200 ? 'one' : 'two');
      expect((await fsPromises.lstat(at('link-1'))).isSymbolicLink()).toBe(true);
    };
    await race(await revisionOf(api));
    // The same when the file does not exist yet, by any name that is not a dangling link.
    await fsPromises.rm(at('a.txt'));
    if (!first.startsWith('link')) await race(null);
  });

  it('gives a poll the revision, reading the file again only when it changed', async () => {
    await write({ 'a.txt': 'hello' });
    const reads = vi.fn(fsPromises.readFile);
    const api = await start({ fsPromises: { ...fsPromises, readFile: reads } });
    const revision = await revisionOf(api);
    const poll = async (knownRevision) => (await api.get('stat', { path: at('a.txt'), ...(knownRevision ? { knownRevision } : {}) })).body;
    expect(await poll()).toMatchObject({ exists: true, isFile: true, size: 5, revision });
    reads.mockClear();
    expect((await poll(revision)).revision).toBe(revision);
    expect(reads).not.toHaveBeenCalled();
    // Size and time match, but no hash is ever sent for a file this large.
    const { mtimeMs } = await fsPromises.stat(at('a.txt'));
    expect((await poll(`v1:${5 * 1024 * 1024 + 1}:${mtimeMs}:${'a'.repeat(64)}`)).revision).toBe(revision);
    await write({ 'a.txt': 'changed' });
    expect((await poll(revision)).revision).toBe(await revisionOf(api));
    expect((await api.get('stat', { path: at('gone'), optional: 'true' })).body).toEqual({ path: at('gone'), exists: false });
    expect((await api.get('stat', { path: at('gone') })).status).toBe(404);
  });
});

describe('staying inside the project', () => {
  const secret = () => path.join(outside, 'secret.txt');
  beforeEach(() => fsPromises.writeFile(secret(), 'secret'));

  it('refuses every route a path outside it, and links that lead out', async () => {
    await write({ 'a.txt': 'a' });
    if (process.platform !== 'win32') {
      await fsPromises.symlink(secret(), at('link'));
      await fsPromises.symlink(outside, at('folder'));
    }
    const spawn = vi.fn();
    const api = await start({ spawn });
    for (const [run, status] of [
      [() => api.get('read', { path: secret() }), 400],
      [() => api.get('raw', { path: secret() }), 400],
      [() => api.get('stat', { path: secret() }), 400],
      [() => api.get(`serve${secret()}`), 400],
      [() => api.get(`serve${secret()}`, { allowOutsideWorkspace: 'true' }), 403],
      [() => api.get('find', { directory: outside, query: 'secret' }), 400],
      [() => api.post('write', { path: secret(), content: 'x' }), 400],
      [() => api.post('write', { path: `${root}/../outside/secret.txt`, content: 'x' }), 400],
      [() => api.post('mkdir', { path: path.join(outside, 'new') }), 400],
      [() => api.post('mkdir', { path: path.join(outside, 'new'), allowOutsideWorkspace: true }), 403],
      [() => api.post('delete', { path: secret() }), 400],
      [() => api.post('rename', { oldPath: at('a.txt'), newPath: path.join(outside, 'a.txt') }), 400],
      [() => api.post('rename', { oldPath: secret(), newPath: at('b.txt') }), 400],
      [() => api.post('exec', { commands: ['id'], cwd: outside }), 403],
      [() => api.post('exec', { commands: ['id'], cwd: '/' }), 403],
      ...(process.platform === 'win32' ? [] : [
        [() => api.get('read', { path: at('link') }), 403],
        [() => api.get('raw', { path: at('link') }), 403],
        [() => api.get('stat', { path: at('link') }), 403],
        [() => api.get(`serve${at('link')}`), 403],
        [() => api.post('write', { path: at('link'), content: 'x' }), 403],
        [() => api.post('write', { path: at('folder/new.txt'), content: 'x' }), 403],
        [() => api.post('mkdir', { path: at('folder/new') }), 403],
        [() => api.post('delete', { path: at('folder/secret.txt') }), 403],
        [() => api.post('rename', { oldPath: at('folder/secret.txt'), newPath: at('b.txt') }), 403],
        [() => api.post('rename', { oldPath: at('a.txt'), newPath: at('folder/a.txt') }), 403],
      ]),
    ]) {
      expect([run.toString(), (await run()).status]).toEqual([run.toString(), status]);
    }
    expect(spawn).not.toHaveBeenCalled();
    expect([await fsPromises.readdir(outside), await fsPromises.readFile(secret(), 'utf8'), await read('a.txt')]).toEqual([['secret.txt'], 'secret', 'a']);
  });

  it('opens one file outside it with a grant for that file and use', async () => {
    const other = path.join(outside, 'other.txt');
    await fsPromises.writeFile(other, 'other');
    const { outsideFileGrant } = await mintOutsideFileGrant(secret(), { scopes: ['read', 'raw'] });
    const api = await start();
    const open = (route, target, grant = outsideFileGrant) => api.get(route, { path: target, allowOutsideWorkspace: 'true', ...(grant ? { outsideFileGrant: grant } : {}) });
    expect(await open('read', secret())).toMatchObject({ status: 200, body: 'secret' });
    const raw = await open('raw', secret());
    expect([raw.status, raw.header('referrer-policy')]).toEqual([200, 'no-referrer']);
    expect(await open('read', secret(), null)).toMatchObject({ status: 400, body: { error: 'Outside workspace file access requires a grant' } });
    expect(await open('read', other)).toMatchObject({ status: 400, body: { error: 'Outside workspace file grant does not match requested path' } });
    expect((await open('stat', secret())).status).toBe(400);
    expect((await open('read', secret(), 'made-up')).status).toBe(400);
    await expect(mintOutsideFileGrant(outside)).rejects.toThrow('require a file path');
  });
});

describe('reading a file', () => {
  it('waits for a writer that has emptied the file but not filled it yet', async () => {
    await write({ 'a.txt': 'done' });
    let empty = 1;
    const readFile = vi.fn(async (...args) => (empty-- > 0 ? '' : fsPromises.readFile(...args)));
    const api = await start({ fsPromises: { ...fsPromises, readFile } });
    expect((await api.get('read', { path: at('a.txt') })).body).toBe('done');
    // It gives up in the end.
    empty = Infinity;
    readFile.mockClear();
    expect((await api.get('read', { path: at('a.txt') })).status).toBe(200);
    expect(readFile).toHaveBeenCalledTimes(4);
  });

  it('serves raw files that cannot run script or be mistaken for another type', async () => {
    await write({ 'logo.svg': '<svg/>', 'logo.png': 'png', '文件.txt': 'x', 'page.html': '<p>' });
    const api = await start();
    for (const [name, type, sandboxed] of [['logo.svg', 'image/svg+xml', true], ['logo.png', 'image/png', false], ['page.html', 'application/octet-stream', false]]) {
      const raw = await api.get('raw', { path: at(name) });
      expect([raw.status, raw.header('content-type'), raw.header('x-content-type-options'), (raw.header('content-security-policy') ?? '').includes('sandbox')]).toEqual([200, type, 'nosniff', sandboxed]);
      expect(raw.header('content-disposition')).toBeNull();
    }
    const disposition = async (name) => (await api.get('raw', { path: at(name), download: 'true' })).header('content-disposition');
    expect(await disposition('logo.png')).toBe('attachment; filename="logo.png"; filename*=UTF-8\'\'logo.png');
    expect(await disposition('文件.txt')).toBe(`attachment; filename=".txt"; filename*=UTF-8''${encodeURIComponent('文件.txt')}`);
    expect((await api.get(`serve${at('page.html')}`)).header('content-type')).toContain('text/html');
    expect((await api.get('raw', { path: at('gone') })).status).toBe(404);
    expect((await api.get('raw', { path: root })).status).toBe(400);
  });
});

describe('changing files and folders', () => {
  it('makes, renames, and deletes them', async () => {
    const api = await start();
    expect(await api.post('mkdir', { path: at('src/lib') })).toMatchObject({ status: 200, body: { success: true, path: at('src/lib') } });
    await write({ 'src/lib/a.txt': 'a' });
    expect((await api.post('rename', { oldPath: at('src/lib'), newPath: at('src/util') })).body).toEqual({ success: true, path: at('src/util') });
    expect(await read('src/util/a.txt')).toBe('a');
    expect((await api.post('rename', { oldPath: at('gone'), newPath: at('b') })).status).toBe(404);
    expect((await api.post('delete', { path: at('src') })).status).toBe(200);
    expect(await fsPromises.readdir(root)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('deletes and renames a link, not what it points at', async () => {
    await fsPromises.writeFile(path.join(outside, 'kept.txt'), 'kept');
    await fsPromises.symlink(outside, at('link'));
    const api = await start();
    expect((await api.post('rename', { oldPath: at('link'), newPath: at('moved') })).status).toBe(200);
    expect((await api.post('delete', { path: at('moved') })).status).toBe(200);
    expect([await fsPromises.readdir(root), await fsPromises.readdir(outside)]).toEqual([[], ['kept.txt']]);
  });

  it('clones a repository without letting Git ask for a password', async () => {
    const spawn = fakeSpawn(exits());
    const api = await start({ spawn });
    const remoteUrl = 'https://github.com/example/repository.git';
    const parent = path.join(outside, 'projects');
    for (const destinationPath of [path.join(parent, 'repository'), `${parent}/`, parent]) {
      expect((await api.post('clone', { remoteUrl, destinationPath })).body).toEqual({ success: true, path: path.join(parent, 'repository'), output: '' });
      expect(spawn).toHaveBeenLastCalledWith('git', ['clone', '--', remoteUrl, 'repository'], expect.objectContaining({ cwd: parent, env: expect.objectContaining({ GIT_TERMINAL_PROMPT: '0' }) }));
    }
    spawn.mockClear();
    expect(await api.post('clone', { destinationPath: parent })).toMatchObject({ status: 400, body: { error: 'Repository URL is required' } });
    await fsPromises.mkdir(path.join(parent, 'repository'));
    expect((await api.post('clone', { remoteUrl, destinationPath: parent })).status).toBe(409);
    expect(spawn).not.toHaveBeenCalled();
    const failing = await start({ spawn: fakeSpawn(exits('fatal: not found', 128)) });
    expect(await failing.post('clone', { remoteUrl, destinationPath: path.join(parent, 'other') })).toMatchObject({ status: 500, body: { error: 'fatal: not found' } });
  });
});

describe('listing and finding files', () => {
  it.skipIf(process.platform === 'win32')('keeps the asked-for path when it goes through a link', async () => {
    await write({ 'real/src/app.ts': '', 'real/README.md': '' });
    await fsPromises.symlink(at('real'), at('link'));
    const api = await start();
    const listed = (await api.get('list', { path: at('link') })).body;
    const entry = (name, isDirectory) => ({ name, path: at(`link/${name}`), isDirectory, isFile: !isDirectory, isSymbolicLink: false });
    expect(listed).toEqual({ path: at('link'), entries: expect.arrayContaining([entry('src', true), entry('README.md', false)]) });
    expect((await api.get('list', { path: root })).body.entries).toContainEqual({ name: 'link', path: at('link'), isDirectory: true, isFile: false, isSymbolicLink: true });
    expect((await api.get('find', { directory: at('link'), query: 'app', type: 'file' })).body.files).toEqual([{ name: 'app.ts', path: at('link/src/app.ts'), relativePath: 'src/app.ts', extension: 'ts' }]);
    expect((await api.get('find', { directory: at('link'), query: 'src', type: 'directory' })).body.files).toEqual([{ name: 'src', path: at('link/src'), relativePath: 'src' }]);
    expect((await api.get('list', { path: at('gone') })).status).toBe(404);
  });

  it.each(['EACCES', 'EPERM'])('says when the system refuses (%s)', async (code) => {
    const api = await start({ fsPromises: { ...fsPromises, readdir: async () => { throw Object.assign(new Error('denied'), { code }); } } });
    expect(await api.get('list', { path: root })).toMatchObject({ status: 403, body: { error: 'Access to directory denied', reason: 'os-permission' } });
  });

  it('leaves out what Git ignores, when asked', async () => {
    await write({ 'ignored.ts': '', 'visible.ts': '', '.gitignore': 'ignored.ts\n' });
    const api = await start();
    await api.post('exec', { commands: ['git init'], cwd: root });
    const found = async (respectGitignore) => (await api.get('find', { directory: root, query: 'i', type: 'file', respectGitignore })).body.files.map((file) => file.name).sort();
    expect([await found('true'), await found('false')]).toEqual([['visible.ts'], ['ignored.ts', 'visible.ts']]);
    const listed = async (query) => (await api.get('list', { path: root, ...query })).body.entries.map((entry) => entry.name).includes('ignored.ts');
    expect([await listed({}), await listed({ respectGitignore: 'true' })]).toEqual([true, false]);
  });

  it('asks Git once for searches that run together, and fails rather than show ignored files', async () => {
    await write({ 'app.ts': '' });
    let answer;
    const spawn = fakeSpawn((child) => { answer = () => child.emit('close', 0, null); });
    const find = (api, type) => api.get('find', { directory: root, query: 'app', type, respectGitignore: 'true' });
    const api = await start({ spawn });
    const searches = [find(api, 'file'), find(api, 'directory')];
    await vi.waitFor(() => expect(answer).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 20));
    answer();
    expect((await Promise.all(searches)).map((result) => result.status)).toEqual([200, 200]);
    expect(spawn).toHaveBeenCalledTimes(1);

    vi.stubEnv('PICHAMBER_GIT_CHECK_IGNORE_TIMEOUT_MS', '5');
    const stalled = fakeSpawn(() => {});
    const failed = await find(await start({ spawn: stalled }), 'file');
    expect([failed.status, failed.body.files]).toEqual([500, undefined]);
    expect(stalled.mock.results[0].value.kill).toHaveBeenCalled();
  });
});

describe('running commands', () => {
  const GIT_DIR = 'git rev-parse --absolute-git-dir';
  const counting = async (run = exits('/repo/.git\n')) => {
    const spawn = fakeSpawn(run);
    const api = await start({ spawn });
    return { spawn, exec: async (command, cwd = root) => (await api.post('exec', { commands: [command], cwd })).body };
  };

  it('runs them in the folder and reports each one', async () => {
    const api = await start();
    const { body } = await api.post('exec', { commands: ['pwd', 'exit 3', ' '], cwd: root });
    expect(body).toMatchObject({ status: 'done', success: false, results: [{ command: 'pwd', success: true, stdout: root }, { command: 'exit 3', success: false }, { success: false, error: 'Invalid command' }] });
    expect((await api.get(`exec/${body.jobId}`)).body).toEqual(body);
    expect((await api.get('exec/other')).status).toBe(404);
    expect(await api.post('exec', { commands: ['id'], cwd: root, background: true })).toMatchObject({ status: 400, body: { error: 'Background command execution is not allowed' } });
  });

  it('answers a repeated read-only Git question from memory', async () => {
    const { spawn, exec } = await counting();
    const spaced = 'git   rev-parse   --absolute-git-dir';
    const answers = await Promise.all([exec(GIT_DIR), exec(spaced)]);
    answers.push(await exec(spaced));
    expect(answers.map(({ results: [result] }) => [result.command, result.stdout])).toEqual([GIT_DIR, spaced, spaced].map((command) => [command, '/repo/.git']));
    expect(spawn).toHaveBeenCalledTimes(1);
    await fsPromises.mkdir(at('other'));
    await exec(GIT_DIR, at('other'));
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a command that can change its answer', 'git status', exits('clean\n')],
    ['a failure', GIT_DIR, exits('', 128)],
    ['anything when turned off', GIT_DIR, exits('x'), '0'],
    ['an answer past its time', GIT_DIR, exits('x'), '1'],
  ])('never remembers %s', async (_what, command, run, ttl) => {
    if (ttl) vi.stubEnv('PICHAMBER_GIT_READ_CACHE_TTL_MS', ttl);
    const { spawn, exec } = await counting(run);
    await exec(command);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await exec(command);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('forgets the oldest answer past 500', async () => {
    const folders = Array.from({ length: 501 }, (_, index) => at(`d${index}`));
    await Promise.all(folders.map((folder) => fsPromises.mkdir(folder)));
    const { spawn, exec } = await counting();
    for (const folder of folders) await exec(GIT_DIR, folder);
    spawn.mockClear();
    await exec(GIT_DIR, folders[500]);
    expect(spawn).not.toHaveBeenCalled();
    await exec(GIT_DIR, folders[0]);
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});

describe('the server machine\'s own windows and folders', () => {
  it.each([
    ['linux', 'xdg-open', () => [root]],
    ['darwin', 'open', () => ['-R', at('file.txt')]],
  ])('reveals a file on %s, or says the file browser did not start', async (platform, command, args) => {
    await write({ 'file.txt': '' });
    const reveal = async (spawn) => (await start({ spawn, platform })).post('reveal', { path: at('file.txt') });
    const works = fakeSpawn((child) => child.emit('spawn'));
    expect((await reveal(works)).body).toEqual({ success: true, path: at('file.txt') });
    expect(works).toHaveBeenCalledWith(command, args(), { windowsHide: true, stdio: 'ignore', detached: true });
    expect(works.mock.results[0].value.unref).toHaveBeenCalledOnce();

    const missing = Object.assign(new Error('not found'), { code: 'ENOENT' });
    const fails = fakeSpawn((child) => child.emit('error', missing));
    for (const spawn of [fails, () => { throw missing; }]) {
      expect(await reveal(spawn)).toMatchObject({ status: 500, body: { error: 'Failed to launch file browser' } });
    }
    expect(fails.mock.results[0].value.unref).not.toHaveBeenCalled();
  });

  it('reports the home folder and PiChamber\'s data folder', async () => {
    const api = await start({ resolvePiChamberDataDir: () => '/data/pichamber' });
    expect((await api.get('home')).body).toEqual({ home: outside, pichamberDataDir: '/data/pichamber' });
  });

  it('tells a picked folder, a cancelled pick, and a host without a picker apart', async () => {
    const pick = async (picked) => {
      const { status, body } = await (await start({ pickDirectory: async () => picked })).post('pick-directory', { path: outside });
      return [status, body];
    };
    expect(await pick({ status: 'ok', path: root })).toEqual([200, { path: root }]);
    expect(await pick({ status: 'cancelled' })).toEqual([200, { cancelled: true }]);
    expect(await pick({ status: 'unavailable' })).toEqual([501, { error: 'Folder picker is not available on this host.' }]);
    expect((await pick({ status: 'ok', path: '' }))[0]).toBe(500);
  });

  it('sends a project\'s icon sandboxed, and tells none from an error', async () => {
    const api = await start();
    const icon = (query) => api.get('project-icon', query);
    // Never the server's own folder.
    expect((await icon({})).status).toBe(400);
    expect((await icon({ directory: root })).status).toBe(204);
    await write({ 'favicon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>' });
    // "None" is remembered for a minute, so ask a new server.
    const sent = await (await start()).get('project-icon', { directory: root });
    expect([sent.status, sent.header('content-type'), sent.header('x-content-type-options')]).toEqual([200, 'image/svg+xml', 'nosniff']);
    expect(sent.header('content-security-policy')).toContain('sandbox');
    const gone = await start({ resolveProjectDirectory: async () => ({ directory: null, error: 'Directory not found' }) });
    expect((await gone.get('project-icon', { directory: '/gone' })).status).toBe(404);
  });
});
