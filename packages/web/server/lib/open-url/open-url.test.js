import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { afterTest } from '../http.test-kit.js';
import { ensureOpenUrlBrowser, installOpenUrlBrowser } from './browser-env.js';
import { handleBrowserArguments } from './browser-handler.mjs';
import { createOpenUrlIntake } from './intake.js';

const PAGE = 'http://localhost:3000/review?a=1&b=$HOME';

let dir;
let socketPath;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'pc-open-url-'));
  socketPath = path.join(dir, 'run', 'open-url.sock');
  afterTest(() => rm(dir, { recursive: true, force: true }));
});

const mode = async (file) => (await stat(file)).mode & 0o777;

/** The server's intake. `published` is what the daemon answers, or the error it throws. */
const startIntake = async ({ published = true, devices = true } = {}) => {
  const requests = [];
  const intake = createOpenUrlIntake({
    socketPath,
    checkIntervalMs: 10,
    hasConnectedDevices: () => devices,
    publish: async (request) => {
      requests.push(request);
      if (published instanceof Error) throw published;
      return { published };
    },
  });
  expect(await intake.start()).toBe(true);
  afterTest(() => intake.stop());
  return { intake, requests };
};

/** Made-up openers, the only programs on PATH. Each writes down what it was given; `broken` ones fail. */
const machineWith = async (openers) => {
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'opened');
  await mkdir(bin);
  await writeFile(log, '');
  for (const [name, works] of Object.entries(openers)) {
    const line = `echo "${name} $* BROWSER=$BROWSER socket=$PICHAMBER_OPEN_URL_SOCKET" >> '${log}'`;
    await writeFile(path.join(bin, name), `#!/bin/sh\n${works ? line : 'exit 1'}\n`, { mode: 0o700 });
  }
  return { bin, opened: async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean) };
};

describe.skipIf(process.platform === 'win32')('opening a page', () => {
  test('a tool that runs $BROWSER reaches the connected devices, with its session', async () => {
    const { requests } = await startIntake();
    const { bin, opened } = await machineWith({ firefox: true });
    const env = { PATH: bin, BROWSER: 'firefox', PI_SESSION_ID: 'session-1' };
    const launcher = await installOpenUrlBrowser({ socketPath, env });
    expect(env).toMatchObject({ BROWSER: launcher, PICHAMBER_ORIGINAL_BROWSER: 'firefox', PICHAMBER_OPEN_URL_SOCKET: socketPath });
    expect([await mode(launcher), await mode(socketPath), await mode(path.dirname(socketPath))]).toEqual([0o700, 0o600, 0o700]);

    const run = (target) => new Promise((resolve, reject) => {
      execFile(launcher, [target], { env }, (error) => (error ? reject(error) : resolve()));
    });
    await run(PAGE);
    expect(requests).toEqual([{ url: PAGE, sessionId: 'session-1' }]);
    expect(await opened()).toEqual([]);

    // Not a page a device can open: the user's own browser gets it, and cannot loop back here.
    await run('/tmp/report.html');
    expect(await opened()).toEqual(['firefox /tmp/report.html BROWSER=firefox socket=']);
    expect(requests).toHaveLength(1);
  });

  test.each([
    ['no device is connected', { devices: false }, 0],
    ['the daemon has no session to show it in', { published: false }, 1],
    ['the daemon is too old to know the request', { published: new Error('UNKNOWN_COMMAND') }, 1],
  ])('when %s, the server\'s own browser opens it', async (_case, state, asked) => {
    const { requests } = await startIntake(state);
    const { bin, opened } = await machineWith({ firefox: true });
    const env = { PATH: bin, BROWSER: '/launcher', PICHAMBER_ORIGINAL_BROWSER: 'firefox', PICHAMBER_OPEN_URL_SOCKET: socketPath };
    expect(await handleBrowserArguments({ args: [PAGE], env })).toBe(0);
    expect(await opened()).toEqual([`firefox ${PAGE} BROWSER=firefox socket=`]);
    expect(requests).toHaveLength(asked);
  });

  test.each([
    ['missing:broken:w3m -T %s:firefox', 'linux', [`w3m -T ${PAGE} BROWSER=missing:broken:w3m -T %s:firefox socket=`], 0],
    ['', 'linux', [`xdg-open ${PAGE} BROWSER= socket=`], 0],
    ['broken', 'linux', [`xdg-open ${PAGE} BROWSER=broken socket=`], 0],
    ['', 'darwin', [], 1],
  ])('without the server, $BROWSER "%s" on %s is tried in order', async (original, platform, expected, exitCode) => {
    const { bin, opened } = await machineWith({ broken: false, w3m: true, firefox: true, 'xdg-open': true, open: false });
    const env = { PATH: bin, BROWSER: '/launcher', PICHAMBER_ORIGINAL_BROWSER: original, PICHAMBER_OPEN_URL_SOCKET: socketPath };
    expect(await handleBrowserArguments({ args: [PAGE, ''], env, platform })).toBe(exitCode);
    expect(await opened()).toEqual(expected);
  });
});

describe.skipIf(process.platform === 'win32')('the intake', () => {
  const post = (body, options = {}) => new Promise((resolve) => {
    const req = http.request({ socketPath, path: '/open', method: 'POST', ...options }, (res) => {
      res.resume().on('end', () => resolve(res.statusCode));
    });
    req.on('error', () => resolve('cut off')).end(body);
  });

  test.each([
    ['another path', '{"url":"http://x.test"}', { path: '/other' }, 404],
    ['another method', '', { method: 'GET' }, 404],
    ['broken JSON', '{oops', {}, 400],
    ['no url', '{}', {}, 400],
    ['too much', JSON.stringify({ url: `http://x.test/${'x'.repeat(9000)}` }), {}, 'cut off'],
  ])('refuses %s', async (_case, body, options, answer) => {
    const { requests } = await startIntake();
    expect(await post(body, options)).toBe(answer);
    expect(requests).toEqual([]);
  });

  test('leaves out a session id that cannot be one', async () => {
    const { requests } = await startIntake();
    for (const sessionId of ['x'.repeat(257), '', 7]) expect(await post(JSON.stringify({ url: PAGE, sessionId }))).toBe(200);
    expect(requests).toEqual([{ url: PAGE }, { url: PAGE }, { url: PAGE }]);
  });

  test('comes back when its folder is cleaned away, takes over a stale socket, and cleans up', async () => {
    const { intake, requests } = await startIntake();
    await rm(path.dirname(socketPath), { recursive: true });
    await vi.waitFor(async () => expect(await post(JSON.stringify({ url: PAGE }))).toBe(200));
    expect(await mode(socketPath)).toBe(0o600);
    expect(requests).toHaveLength(1);
    await intake.stop();
    await expect(stat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });

    // A server that crashed leaves its socket behind.
    const crash = `require('net').createServer().listen(${JSON.stringify(socketPath)}, () => process.kill(process.pid, 'SIGKILL'))`;
    await new Promise((resolve) => { execFile(process.execPath, ['-e', crash], resolve); });
    expect((await stat(socketPath)).isSocket()).toBe(true);
    const next = await startIntake();
    expect(await post(JSON.stringify({ url: PAGE }))).toBe(200);
    expect(next.requests).toHaveLength(1);
  });

  test.each([
    ['linux', 107],
    ['darwin', 103],
  ])('fails fast with OPEN_URL_SOCKET_TOO_LONG when the %s socket path exceeds %d bytes', async (platform, limit) => {
    const tooLong = path.join(dir, 'x'.repeat(Math.max(1, limit + 1 - dir.length - '/open-url.sock'.length)), 'open-url.sock');
    expect(Buffer.byteLength(tooLong)).toBeGreaterThan(limit);
    const intake = createOpenUrlIntake({
      socketPath: tooLong,
      platform,
      hasConnectedDevices: () => true,
      publish: async () => ({ published: true }),
    });
    await expect(intake.start()).rejects.toMatchObject({ code: 'OPEN_URL_SOCKET_TOO_LONG' });
    await expect(stat(path.dirname(tooLong))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe.skipIf(process.platform === 'win32')('the launcher', () => {
  const HANDLER = '/it\'s/handler.mjs';
  const options = (env, extra) => ({
    socketPath, env, execPath: '/usr/bin/node', runAsNode: false, platform: 'linux', handlerPath: HANDLER, ...extra,
  });

  test.each([
    [false, `exec '/usr/bin/node' '/it'\\''s/handler.mjs' "$@"`],
    [true, `exec env ELECTRON_RUN_AS_NODE=1 '/usr/bin/node' '/it'\\''s/handler.mjs' "$@"`],
  ])('quotes its paths (as Electron: %s)', async (runAsNode, line) => {
    expect(await readFile(await installOpenUrlBrowser(options({}, { runAsNode })), 'utf8')).toContain(line);
  });

  test('is put back when removed or changed, and never recorded as the user\'s own browser', async () => {
    const env = { BROWSER: 'firefox' };
    const launcher = await ensureOpenUrlBrowser(options(env));
    const script = await readFile(launcher, 'utf8');
    const { mtimeMs } = await stat(launcher);
    expect(await ensureOpenUrlBrowser(options(env))).toBe(launcher);
    expect((await stat(launcher)).mtimeMs).toBe(mtimeMs);
    for (const damage of [
      () => rm(path.dirname(launcher), { recursive: true }),
      () => writeFile(launcher, '#!/bin/sh\necho changed\n'),
      () => chmod(launcher, 0o777),
    ]) {
      await damage();
      expect(await ensureOpenUrlBrowser(options(env))).toBe(launcher);
      expect([await readFile(launcher, 'utf8'), await mode(launcher)]).toEqual([script, 0o700]);
    }
    expect(env.PICHAMBER_ORIGINAL_BROWSER).toBe('firefox');
  });

  /** Folders by name, each unsafe in its own way. */
  const folder = async (kind) => {
    const target = path.join(dir, kind);
    if (kind === 'linked') await symlink(dir, target);
    else await mkdir(target);
    if (kind === 'shared') await chmod(target, 0o777);
    return target;
  };

  test.each(['shared', 'linked', 'with space', 'with:colon', "with'quote", 'with$dollar'])(
    'is not put in a folder that is %s',
    async (kind) => {
      const unsafe = path.join(await folder(kind), 'open-url.sock');
      const privateDir = path.join(dir, 'private');
      expect(await installOpenUrlBrowser(options({}, { socketPath: unsafe, privateDir, tmpdir: dir }))).toBe(path.join(privateDir, 'pichamber-open-url'));
      const temporary = path.dirname(await installOpenUrlBrowser(options({}, { socketPath: unsafe, tmpdir: dir })));
      expect(temporary).toMatch(new RegExp(`^${dir}/pichamber-open-url-.{6}$`));
      expect(await mode(temporary)).toBe(0o700);
    },
  );

  test('is not put in a temp folder $BROWSER cannot name', async () => {
    const spaced = await folder('with space');
    expect(await installOpenUrlBrowser(options({}, { socketPath: path.join(spaced, 'open-url.sock'), tmpdir: spaced }))).toBeNull();
  });

  test.each([
    ['another user owns the folder', { uid: process.getuid?.() + 1 }],
    ['it is Windows', { platform: 'win32' }],
    ['there is no socket', { socketPath: '' }],
  ])('leaves $BROWSER alone when %s', async (_case, extra) => {
    const env = { BROWSER: 'firefox' };
    expect(await installOpenUrlBrowser(options(env, extra))).toBeNull();
    expect(env).toEqual({ BROWSER: 'firefox' });
  });

  test.each([[{ BROWSER: 'firefox' }], [{}]])('gives %j back when no folder can hold it any more', async (original) => {
    const env = { ...original };
    await ensureOpenUrlBrowser(options(env));
    await chmod(path.dirname(socketPath), 0o777);
    expect(await ensureOpenUrlBrowser(options(env))).toBeNull();
    expect(env).toEqual(original);
  });
});
