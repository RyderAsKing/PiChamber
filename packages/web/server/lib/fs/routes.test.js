import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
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
  vi.spyOn(os, 'homedir').mockReturnValue(outside);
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
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new EventEmitter(), kill: vi.fn(), unref: vi.fn() });
  queueMicrotask(() => run(child, options));
  return child;
});
const exits = (stdout = '', code = 0) => (child) => {
  if (stdout) child.stdout.write(stdout);
  child.emit('close', code, null);
};

/** The real routes over a real project folder. `get` and `post` take a path below /api/fs. */
const start = async (overrides = {}) => {
  const app = express();
  app.use(express.json());
  registerFsRoutes(app, {
    normalizeDirectoryPath: (value) => value,
    // A page names its project itself; the server's own folder is none.
    resolveProjectDirectory: async (req) => ({ directory: req.path ? root : req.query.directory }),
    buildAugmentedPath: (value) => value,
    resolveGitBinaryForSpawn: () => 'git',
    configRoots: [path.join(outside, '.config'), path.join(outside, 'data', 'projects')],
    ...overrides,
  });
  const origin = await serve(app);
  return {
    get: (route, query = {}) => request(`${origin}/api/fs/${route}?${new URLSearchParams(query)}`),
    post: (route, body) => request(`${origin}/api/fs/${route}`, { method: 'POST', body }),
  };
};

/** Where a page is shown from. */
const page = (name) => `serve/${Buffer.from(root).toString('base64url')}/${name}`;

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
      [() => api.get(page(encodeURIComponent('../outside/secret.txt'))), 400],
      [() => api.get(page('a.txt'), { allowOutsideWorkspace: 'true' }), 403],
      [() => api.get('find', { directory: outside, query: 'secret' }), 400],
      [() => api.post('write', { path: secret(), content: 'x' }), 400],
      [() => api.post('write', { path: `${root}/../outside/secret.txt`, content: 'x' }), 400],
      [() => api.post('mkdir', { path: path.join(outside, 'new') }), 400],
      [() => api.post('mkdir', { path: path.join(outside, 'new'), allowOutsideWorkspace: true }), 403],
      [() => api.post('delete', { path: secret() }), 400],
      [() => api.post('rename', { oldPath: at('a.txt'), newPath: path.join(outside, 'a.txt') }), 400],
      [() => api.post('rename', { oldPath: secret(), newPath: at('b.txt') }), 400],
      ...(process.platform === 'win32' ? [] : [
        [() => api.get('read', { path: at('link') }), 403],
        [() => api.get('raw', { path: at('link') }), 403],
        [() => api.get('stat', { path: at('link') }), 403],
        [() => api.get(page('link')), 403],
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

  it.skipIf(process.platform === 'win32')('is also the folder a link to it leads to', async () => {
    await write({ 'a.txt': 'a' });
    const link = path.join(outside, 'linked');
    await fsPromises.symlink(root, link);
    const api = await start();
    expect(await api.post('mkdir', { path: path.join(link, 'new/deep') })).toMatchObject({ status: 200, body: { path: path.join(link, 'new/deep') } });
    expect((await api.get('read', { path: path.join(link, 'a.txt') })).body).toBe('a');
    expect((await fsPromises.stat(at('new/deep'))).isDirectory()).toBe(true);
    // The link itself lies outside.
    expect((await api.post('delete', { path: link })).status).toBe(403);
    expect((await api.get('read', { path: path.join(link, '../secret.txt') })).status).toBe(400);
  });

  it('allows the project settings kept in PiChamber\'s data folder, and nothing beside them', async () => {
    const api = await start();
    const kept = (name) => path.join(outside, 'data', name);
    expect((await api.post('write', { path: kept('projects/a.json'), content: '{}', expectedRevision: null })).status).toBe(200);
    expect((await api.get('read', { path: kept('projects/a.json') })).status).toBe(200);
    expect((await api.get('read', { path: kept('jwt-secret') })).status).toBe(400);
  });

  it.skipIf(process.platform === 'win32')('opens and saves files in the extra folders its sandbox was given, and nothing beside them', async () => {
    const extra = (name) => path.join(outside, name);
    for (const folder of ['docs', 'shared', 'shared/deep']) await fsPromises.mkdir(extra(folder));
    for (const name of ['docs/a.txt', 'shared/a.txt', 'shared/page.html']) await fsPromises.writeFile(extra(name), 'a');
    await fsPromises.symlink(extra('docs'), at('docs'));
    await fsPromises.symlink(extra('shared'), at('shared'));
    // What a session could leave behind to lead further.
    await fsPromises.symlink(secret(), extra('shared/link'));
    await fsPromises.symlink(outside, extra('shared/up'));
    const asked = [];
    const api = await start({
      extraFoldersFor: async (directory) => {
        asked.push(directory);
        return [{ path: extra('docs'), access: 'read' }, { path: extra('shared'), access: 'readWrite' }];
      },
    });
    for (const [folder, access] of [['docs', 'read'], ['shared', 'readWrite']]) {
      // By its link in the project and by its own path.
      for (const file of [at(`${folder}/a.txt`), extra(`${folder}/a.txt`)]) {
        const opened = await api.get('read', { path: file });
        expect([opened.status, opened.body, opened.header('x-pichamber-extra-folder')]).toEqual([200, 'a', access]);
        expect((await api.get('stat', { path: file })).body).toMatchObject({ exists: true, extraFolder: access });
        expect((await api.get('raw', { path: file })).status).toBe(200);
        expect((await api.post('write', { path: file, content: 'a' })).status).toBe(access === 'read' ? 403 : 200);
      }
    }
    expect((await api.get('stat', { path: extra('shared/gone.txt'), optional: 'true' })).body).toMatchObject({ exists: false });
    expect((await api.post('write', { path: at('shared/new.txt'), content: 'new', expectedRevision: null })).status).toBe(200);
    expect(await fsPromises.readFile(extra('shared/new.txt'), 'utf8')).toBe('new');
    for (const [run, status] of [
      [() => api.get('read', { path: secret() }), 400],
      // Whether a file exists outside is not told either.
      [() => api.get('stat', { path: extra('gone.txt'), optional: 'true' }), 400],
      [() => api.get('read', { path: extra('docs/../secret.txt') }), 400],
      [() => api.get('read', { path: at('shared/link') }), 403],
      [() => api.get('read', { path: extra('shared/up/secret.txt') }), 400],
      [() => api.post('write', { path: at('shared/link'), content: 'x' }), 403],
      [() => api.post('write', { path: at('shared/up/new.txt'), content: 'x' }), 403],
      [() => api.post('write', { path: at('docs/new.txt'), content: 'x' }), 403],
      // A page's scripts could read what it can load.
      [() => api.get(page('shared/page.html')), 403],
      [() => api.post('mkdir', { path: at('shared/new') }), 403],
      [() => api.post('delete', { path: at('shared/a.txt') }), 403],
      [() => api.post('delete', { path: extra('shared') }), 400],
      [() => api.post('rename', { oldPath: at('shared/a.txt'), newPath: at('b.txt') }), 403],
    ]) {
      expect([run.toString(), (await run()).status]).toEqual([run.toString(), status]);
    }
    expect((await fsPromises.readdir(outside)).sort()).toEqual(['docs', 'secret.txt', 'shared']);
    expect([await fsPromises.readFile(secret(), 'utf8'), await fsPromises.readFile(extra('docs/a.txt'), 'utf8')]).toEqual(['secret', 'a']);
    expect(new Set(asked)).toEqual(new Set([root]));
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

    const granted = await api.post('grant', { path: secret() });
    expect(granted.status).toBe(200);
    const sessionGrant = granted.body.outsideFileGrant;
    expect(await api.post('write', { path: secret(), content: 'updated', allowOutsideWorkspace: true, outsideFileGrant: sessionGrant })).toMatchObject({ status: 200, body: { success: true } });
    expect(await fsPromises.readFile(secret(), 'utf8')).toBe('updated');
    expect((await api.post('write', { path: other, content: 'wrong', allowOutsideWorkspace: true, outsideFileGrant: sessionGrant })).status).toBe(400);
    await expect(mintOutsideFileGrant(outside)).rejects.toThrow('require a file path');
  });

  it('rechecks the resolved target when a granted write is locked', async () => {
    const other = path.join(outside, 'other.txt');
    await fsPromises.writeFile(other, 'other');
    const { outsideFileGrant } = await mintOutsideFileGrant(secret(), { scopes: ['write'] });
    let calls = 0;
    const api = await start({
      fsPromises: {
        ...fsPromises,
        realpath: async () => {
          calls += 1;
          return calls === 1 ? secret() : other;
        },
      },
    });
    const response = await api.post('write', {
      path: secret(), content: 'wrong', allowOutsideWorkspace: true, outsideFileGrant,
    });
    expect(response.status).toBe(400);
    expect(await fsPromises.readFile(other, 'utf8')).toBe('other');
    expect(await fsPromises.readFile(secret(), 'utf8')).toBe('secret');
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
    expect((await api.get('raw', { path: at('gone') })).status).toBe(404);
    expect((await api.get('raw', { path: root })).status).toBe(400);
  });
});

describe('a page of a project', () => {
  it('finds its own files, also with a pass in its address, and nothing of PiChamber\'s', async () => {
    await write({ 'site/index.html': '<p>', 'site/app.js': '1' });
    await fsPromises.mkdir(path.join(outside, '.config'));
    await fsPromises.writeFile(path.join(outside, '.config', 'settings.json'), '{}');
    const api = await start();
    expect((await api.get(page('site/index.html'))).header('content-type')).toContain('text/html');
    expect((await api.get(page('site/app.js').replace('/site', '.a-pass/site'))).status).toBe(200);
    expect((await api.get('read', { path: path.join(outside, '.config', 'settings.json') })).status).toBe(200);
    expect((await api.get(page(encodeURIComponent('../outside/.config/settings.json')))).status).toBe(400);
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

  it('never renames one onto another', async () => {
    await write({ 'a.txt': 'a', 'b.txt': 'b' });
    const api = await start();
    expect(await api.post('rename', { oldPath: at('a.txt'), newPath: at('b.txt') })).toMatchObject({ status: 409, body: { error: 'b.txt already exists' } });
    expect((await api.post('rename', { oldPath: at('a.txt'), newPath: at('a.txt') })).status).toBe(200);
    expect([await read('a.txt'), await read('b.txt')]).toEqual(['a', 'b']);
  });

  it.skipIf(process.platform === 'win32')('takes a space at the end of a name for a part of it', async () => {
    await write({ 'a.txt': 'kept', 'a.txt ': 'spaced', 'lib/x': '', 'lib /y': '' });
    const api = await start();
    expect((await api.get('read', { path: at('a.txt ') })).body).toBe('spaced');
    expect((await api.get('list', { path: at('lib ') })).body.entries.map(({ name }) => name)).toEqual(['y']);
    expect((await api.post('delete', { path: at('a.txt ') })).status).toBe(200);
    expect(await fsPromises.readdir(root)).toEqual(['a.txt', 'lib', 'lib ']);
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
  });

  it('sees a folder made after it was missing, and a link that was moved', async () => {
    await write({ 'a/one': '', 'b/two': '' });
    const api = await start();
    const names = async (name) => (await api.get('list', { path: at(name) })).body.entries?.map((entry) => entry.name);
    expect(await names('late')).toBeUndefined();
    await write({ 'late/file': '' });
    expect(await names('late')).toEqual(['file']);
    if (process.platform === 'win32') return;
    await fsPromises.symlink(at('a'), at('link'));
    expect(await names('link')).toEqual(['one']);
    await fsPromises.rm(at('link'));
    await fsPromises.symlink(at('b'), at('link'));
    expect(await names('link')).toEqual(['two']);
  });

  it.each(['EACCES', 'EPERM'])('says when the system refuses (%s)', async (code) => {
    const api = await start({ fsPromises: { ...fsPromises, readdir: async () => { throw Object.assign(new Error('denied'), { code }); } } });
    expect(await api.get('list', { path: root })).toMatchObject({ status: 403, body: { error: 'Access to directory denied', reason: 'os-permission' } });
  });

  it('leaves out what Git ignores, when asked', async () => {
    await write({ 'ignored.ts': '', 'ignoré.ts': '', 'visible.ts': '', '.gitignore': 'ignor*.ts\n' });
    const api = await start();
    execFileSync('git', ['init', '-q'], { cwd: root });
    const found = async (respectGitignore) => (await api.get('find', { directory: root, query: 'i', type: 'file', respectGitignore })).body.files.map((file) => file.name).sort();
    expect([await found('true'), await found('false')]).toEqual([['visible.ts'], ['ignored.ts', 'ignoré.ts', 'visible.ts']]);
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

  it('starts the macOS picker only at a folder that exists; the others cope, and under WSL Linux cannot tell', async () => {
    const pickDirectory = vi.fn(async () => ({ status: 'cancelled' }));
    for (const [platform, from] of [['darwin', root], ['darwin', at('not-yet')], ['linux', 'C:\\Users\\dev']]) {
      await (await start({ platform, pickDirectory })).post('pick-directory', { path: from });
    }
    expect(pickDirectory.mock.calls.map(([options]) => options.defaultPath)).toEqual([root, '', 'C:\\Users\\dev']);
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
