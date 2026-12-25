import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { afterTest, request } from '../http.test-kit.js';
import { createRequestSecurityRuntime } from '../security/request-security.js';
import { createTerminalRuntime } from './runtime.js';
import { createTerminalWsControlFrame, readTerminalWsControlFrame } from './terminal-ws-protocol.js';

const ESC = '\u001b';
const ST = `${ESC}\\`;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const folder = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-terminal-'));
  afterTest(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/**
 * The terminal routes and socket on a real server, with made-up shells in
 * /bin. A process has no pid, so nothing real is ever signalled.
 */
const start = async ({ shells = ['sh', 'bash', 'zsh'], ignoresTerm = false, ...options } = {}) => {
  const processes = [];
  const spawn = (file, args, { cwd, env }) => {
    const events = new EventEmitter();
    const listen = (event) => (handler) => {
      events.on(event, handler);
      return { dispose: () => events.off(event, handler) };
    };
    const pty = {
      // Linux starts the shell through `env -u ARGV0`; bun-pty would bring the variable back.
      command: file.endsWith('/env') ? args.slice(2) : [file, ...args],
      wrapped: file.endsWith('/env') ? args.slice(0, 2) : null,
      cwd,
      env,
      writes: [],
      sizes: [],
      kills: [],
      write: (data) => pty.writes.push(data),
      resize: (cols, rows) => pty.sizes.push([cols, rows]),
      onData: listen('data'),
      onExit: listen('exit'),
      print: (data) => events.emit('data', data),
      exit: (exitCode = 0) => events.emit('exit', { exitCode, signal: 0 }),
      kill(signal = 'SIGTERM') {
        pty.kills.push(signal);
        if (!ignoresTerm) pty.exit();
      },
    };
    processes.push(pty);
    return pty;
  };
  const app = express().use(express.json());
  const server = http.createServer(app);
  const executables = shells.map((name) => `/bin/${name}`);
  const runtime = createTerminalRuntime({
    app,
    server,
    fs: { promises: { stat: (file) => fs.promises.stat(file), readFile: async () => '# shells\n/bin/false\n' } },
    path,
    uiAuthController: null,
    buildAugmentedPath: () => '/bin',
    findExecutable: (name) => executables.find((file) => file === `/bin/${name}`) ?? null,
    isExecutable: (file) => executables.includes(file),
    security: createRequestSecurityRuntime(),
    loadPtyProvider: async () => ({ backend: 'fake-pty', spawn }),
    terminalTerminationGraceMs: 10,
    ...options,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  afterTest(async () => {
    await runtime.shutdown();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const cwd = folder();
  const post = (address, body) => request(`${base}/api/terminal/${address}`, { method: 'POST', body });
  return {
    base,
    cwd,
    processes,
    spawn,
    runtime,
    post,
    create: (body) => post('create', { sessionId: 'term', cwd, ...body }),
    close: (id = 'term') => request(`${base}/api/terminal/${id}`, { method: 'DELETE' }),
    shells: async () => (await request(`${base}/api/terminal/shells`)).body,
  };
};

/** A device's terminal socket. `next` waits for the next message about a terminal. */
const connect = async (base) => {
  const socket = new WebSocket(`${base.replace('http', 'ws')}/api/terminal/ws`);
  const messages = [];
  socket.on('message', (raw) => messages.push(readTerminalWsControlFrame(raw)));
  await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
  afterTest(() => socket.terminate());
  const send = (message) => socket.send(createTerminalWsControlFrame({ v: 3, ...message }));
  const next = (match) => vi.waitFor(() => {
    const index = messages.findIndex((message) => Object.entries(match).every(([key, value]) => message[key] === value));
    if (index < 0) throw new Error(`No ${JSON.stringify(match)} in ${JSON.stringify(messages)}`);
    return messages.splice(index, 1)[0];
  });
  const attach = async (id = 'term') => {
    send({ t: 'attach', s: id });
    return next({ t: 'snapshot', s: id });
  };
  /** Once this is answered, everything sent before it was handled. */
  const roundTrip = async () => {
    send({ t: 'ping' });
    await next({ t: 'pong' });
  };
  return { socket, send, next, attach, roundTrip, messages };
};

describe('starting a terminal', () => {
  it('runs the shell in its folder, without what belongs to the server process', async () => {
    vi.stubEnv('ARGV0', '/path/to/PiChamber.AppImage');
    vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');
    vi.stubEnv('BASH_ENV', '/etc/server-only');
    const { create, cwd, processes } = await start();
    expect((await create({ cols: 120, rows: 40, themeMode: 'light' })).body).toEqual({ sessionId: 'term', cols: 120, rows: 40, status: 'running' });
    const [shell] = processes;
    expect(shell.cwd).toBe(cwd);
    expect(shell.wrapped).toEqual(process.platform === 'linux' ? ['-u', 'ARGV0'] : null);
    expect(shell.env).toMatchObject({ PATH: '/bin', COLORFGBG: '0;15', NODE_CHANNEL_FD: '', PICHAMBER_SERVER_TERMINAL: '1' });
    expect(Object.keys(shell.env).filter((name) => ['ARGV0', 'ELECTRON_RUN_AS_NODE', 'BASH_ENV'].includes(name))).toEqual([]);
  });

  it.each([
    [{ shell: 'zsh' }, ['/bin/zsh']],
    [{ shell: 'zsh', loginShell: true }, ['/bin/zsh', '-l']],
    [{ shell: 'fish', loginShell: true }, ['/bin/fish', '--login']],
    [{ shell: 'nu', loginShell: true }, ['/bin/nu', '--login']],
    [{ shell: 'pwsh', loginShell: true }, ['/bin/pwsh', '-Login', '-NoExit', '-Command', expect.stringContaining(']7373;prompt')]],
    // Auto takes the environment's choice before the platform's.
    [{}, ['/bin/bash']],
  ])('with %j runs %j', async (body, command) => {
    vi.stubEnv('PICHAMBER_TERMINAL_SHELL', '/bin/bash');
    const { create, processes } = await start({ shells: ['sh', 'bash', 'zsh', 'fish', 'nu', 'pwsh'] });
    await create(body);
    expect(processes[0].command).toEqual(command);
  });

  it.each([
    [{ cwd: import.meta.filename }, 'Invalid working directory'],
    [{ cols: 1001 }, 'Invalid terminal dimensions'],
    [{ rows: 0 }, 'Invalid terminal dimensions'],
    [{ sessionId: 'x'.repeat(129) }, 'Invalid terminal session id'],
    [{ shell: 'zsh -c whoami' }, 'Invalid terminal shell'],
    [{ shell: 'fish' }, 'Terminal shell "fish" is not available'],
    [{ loginShell: 'true' }, 'Invalid terminal login mode'],
    [{ shell: 'sh', loginShell: true }, 'Terminal shell "sh" does not support login mode'],
  ])('refuses %j', async (body, error) => {
    const { create, processes } = await start();
    expect(await create(body)).toMatchObject({ status: 400, body: { error } });
    expect(processes).toEqual([]);
  });

  it('shares one terminal between creates with one id, unless they want different ones', async () => {
    let load;
    const loadPtyProvider = vi.fn(() => new Promise((resolve) => { load = resolve; }));
    const { create, processes, spawn } = await start({ loadPtyProvider });
    const first = create();
    await vi.waitFor(() => expect(loadPtyProvider).toHaveBeenCalled());
    const same = create();
    const refusals = await Promise.all([{ shell: 'zsh' }, { loginShell: true }, { cwd: folder() }].map(create));
    load({ backend: 'fake-pty', spawn });
    expect([await first, await same, await create()].map(({ status }) => status)).toEqual([200, 200, 200]);
    refusals.push(await create({ cwd: folder() }));
    expect(refusals.map(({ body }) => body.error)).toEqual([
      'Terminal session is already being created with a different shell',
      'Terminal session is already being created with a different login mode',
      'Terminal session belongs to a different working directory',
      'Terminal session belongs to a different working directory',
    ]);
    expect(processes).toHaveLength(1);
  });

  it('stops at twenty', async () => {
    const { create } = await start();
    const statuses = await Promise.all(Array.from({ length: 21 }, async (_, index) => (await create({ sessionId: `term-${index}` })).status));
    expect(statuses.sort()).toEqual([...Array(20).fill(200), 429]);
  });

  it('lists the shells it can run, and which have a login mode', async () => {
    vi.stubEnv('SHELL', '/bin/zsh');
    const { shells } = await start();
    expect(await shells()).toEqual([
      { id: 'auto', name: 'Auto', supportsLogin: true },
      { id: 'zsh', name: 'zsh', supportsLogin: true },
      { id: 'bash', name: 'bash', supportsLogin: true },
      { id: 'sh', name: 'sh', supportsLogin: false },
    ]);
  });
});

describe('a running terminal', () => {
  it('keeps devices up to date, each terminal apart, and shows a new one what was missed', async () => {
    const { base, create, processes, close } = await start();
    await create();
    await create({ sessionId: 'other' });
    const [term, other] = processes;
    const device = await connect(base);
    expect(await device.attach()).toMatchObject({ q: 0, history: '', status: 'running' });
    await device.attach('other');
    for (const [s, d] of [['term', 'echo ok\r'], ['other', 'pwd\r'], ['term', 'echo next\r']]) device.send({ t: 'write', s, d });
    await device.roundTrip();
    expect([term.writes, other.writes]).toEqual([['echo ok\r', 'echo next\r'], ['pwd\r']]);

    term.print('ok\r\n');
    expect(await device.next({ t: 'output' })).toMatchObject({ s: 'term', q: 1, d: 'ok\r\n' });
    device.send({ t: 'detach', s: 'other' });
    await device.roundTrip();
    other.print('unseen');
    await device.roundTrip();
    expect(device.messages.filter(({ t }) => t === 'output')).toEqual([]);

    const later = await connect(base);
    expect(await later.attach()).toMatchObject({ q: 1, history: 'ok\r\n', status: 'running' });
    term.exit(7);
    expect(await later.next({ t: 'exit' })).toMatchObject({ s: 'term', q: 2, exitCode: 7 });
    // An exited terminal stays until it is closed.
    expect(await (await connect(base)).attach()).toMatchObject({ history: 'ok\r\n', status: 'exited', exitCode: 7 });
    await close();
    expect(await later.next({ t: 'error' })).toMatchObject({ s: 'term', code: 'CLOSED', fatal: true });
  });

  it.each([
    ['colors, asked when it starts', [`${ESC}]10;?\u0007${ESC}]11;?${ST}x`], [`${ESC}]10;rgb:1b1b/1b1b/1b1b${ST}`, `${ESC}]11;rgb:fafa/f8f8/f0f0${ST}`], 'x'],
    ['a color, asked across two chunks', [`a${ESC}]11;`, `?${ST}b`, 'c'], [`${ESC}]11;rgb:fafa/f8f8/f0f0${ST}`], 'abc'],
    ['the appearance, each time it is asked', [`${ESC}[?996n${ESC}[?996n`], [`${ESC}[?997;2n`, `${ESC}[?997;2n`], ''],
    ['whether it reports appearance changes', [`${ESC}[?2031$p${ESC}[?2031h${ESC}[?2031$p`], [`${ESC}[?2031;2$y`, `${ESC}[?2031;1$y`], ''],
    // Fish waits ten seconds at startup for this one.
    ['what it is, asked across two chunks', [`${ESC}[0`, 'c'], [`${ESC}[?1;2c`], ''],
    ['nothing else, but keeps questions and answers out of the history', [`a${ESC}[6n${ESC}[12;40R${ESC}[>0cb`], [], 'ab'],
    ['nothing to colors and titles, which stay in the history', [`${ESC}[31mred${ESC}[0m${ESC}]0;title\u0007`], [], `${ESC}[31mred${ESC}[0m${ESC}]0;title\u0007`],
  ])('answers %s', async (_name, chunks, answers, history) => {
    const { base, create, processes } = await start();
    await create({ themeMode: 'light', terminalForeground: '#1b1b1b', terminalBackground: '#faf8f0' });
    const live = await connect(base);
    await live.attach();
    for (const chunk of chunks) processes[0].print(chunk);
    expect(processes[0].writes).toEqual(answers);
    expect(await (await connect(base)).attach()).toMatchObject({ history });
    // Devices still get every byte.
    await live.roundTrip();
    expect(live.messages.filter(({ t }) => t === 'output').map(({ d }) => d)).toEqual(chunks);
  });

  it('keeps the newest 512 KiB, never half a character', async () => {
    const { base, create, processes } = await start();
    await create();
    processes[0].print(`${'é'.repeat(256 * 1024)}z`);
    const { history } = await (await connect(base)).attach();
    expect(history).toBe(`${'é'.repeat(256 * 1024 - 1)}z`);
  });

  it('is resized, and told of a new appearance only when it asked to be', async () => {
    const { create, post, processes } = await start();
    await create({ themeMode: 'light' });
    expect(await post('term/resize', { cols: 200, rows: 60 })).toMatchObject({ status: 200, body: { cols: 200, rows: 60 } });
    expect((await post('term/resize', { cols: 1001, rows: 60 })).status).toBe(400);
    expect(processes[0].sizes).toEqual([[200, 60]]);
    await post('term/appearance', { themeMode: 'dark' });
    processes[0].print(`${ESC}[?2031h`);
    for (const themeMode of ['light', 'light', 'dark']) await post('term/appearance', { themeMode });
    expect(processes[0].writes).toEqual([`${ESC}[?997;2n`, `${ESC}[?997;1n`]);
  });

  it.skipIf(process.platform === 'win32')('knows when a command runs in a real shell', async () => {
    const { base, cwd, create } = await start({ loadPtyProvider: async () => ({ backend: 'node-pty', spawn: (await import('node-pty')).spawn }) });
    fs.mkdirSync(path.join(cwd, 'wait'));
    await create({ shell: 'sh' });
    const atPrompt = async () => (await request(`${base}/api/terminal/term/prompt`)).body.atPrompt;
    const device = await connect(base);
    await device.attach();
    await vi.waitFor(async () => expect(await atPrompt()).toBe(true));
    device.send({ t: 'write', s: 'term', d: 'while [ -d wait ]; do sleep 0.05; done | cat\r' });
    await vi.waitFor(async () => expect(await atPrompt()).toBe(false));
    fs.rmdirSync(path.join(cwd, 'wait'));
    await vi.waitFor(async () => expect(await atPrompt()).toBe(true));
  });

  it.each([
    ['text', 'BAD_FRAME'],
    [createTerminalWsControlFrame({ t: 'attach', v: 2, s: 'term' }), 'BAD_FRAME'],
    [createTerminalWsControlFrame({ t: 'attach', v: 3 }), 'BAD_FRAME'],
    [createTerminalWsControlFrame({ t: 'attach', v: 3, s: 'unknown' }), 'SESSION_NOT_FOUND'],
    [createTerminalWsControlFrame({ t: 'write', v: 3, s: 'term', d: '' }), 'BAD_INPUT'],
    [createTerminalWsControlFrame({ t: 'write', v: 3, s: 'done', d: 'x' }), 'NOT_RUNNING'],
  ])('answers the frame %s with %s', async (frame, code) => {
    const { base, create, processes } = await start();
    await create();
    await create({ sessionId: 'done' });
    processes[1].exit();
    const device = await connect(base);
    device.socket.send(frame);
    expect(await device.next({ t: 'error' })).toMatchObject({ code });
  });
});

describe('ending a terminal', () => {
  it('restarts one after the other, keeping the id and only the last process', async () => {
    const { base, create, post, processes } = await start();
    await create();
    processes[0].print('old');
    const device = await connect(base);
    await device.attach();
    const [first, second] = [folder(), folder()];
    const answers = await Promise.all([post('term/restart', { cwd: first }), post('term/restart', { cwd: second, cols: 90, rows: 30, shell: 'zsh', loginShell: true })]);
    expect(answers[1].body).toEqual({ sessionId: 'term', cols: 90, rows: 30, status: 'running' });
    expect(processes.map(({ kills }) => kills.length)).toEqual([1, 1, 0]);
    // The order the two requests arrive in is the network's.
    expect(processes.slice(1).map(({ cwd }) => cwd).sort()).toEqual([first, second].sort());
    // What the old process still prints or how it ends is not the new one's.
    processes[0].print('late');
    expect(await device.next({ t: 'restarted' })).toMatchObject({ s: 'term', history: '' });
    expect(await (await connect(base)).attach()).toMatchObject({ history: '', status: 'running' });
  });

  it('keeps the running process when its replacement cannot start', async () => {
    const { create, post, processes } = await start();
    await create();
    expect(await post('term/restart', { shell: 'fish' })).toMatchObject({ status: 400, body: { error: 'Terminal shell "fish" is not available' } });
    expect(processes.map(({ kills }) => kills)).toEqual([[]]);
  });

  it('leaves no process behind when it is closed while it restarts', async () => {
    let load;
    const { create, post, close, processes } = await start();
    await create();
    const folderIsThere = vi.spyOn(fs.promises, 'stat').mockImplementationOnce(() => new Promise((resolve) => { load = () => resolve({ isDirectory: () => true }); }));
    afterTest(() => folderIsThere.mockRestore());
    const restarting = post('term/restart', {});
    await vi.waitFor(() => expect(load).toBeTruthy());
    await close();
    load();
    expect((await restarting).status).toBe(400);
    expect(processes.map(({ kills }) => kills.length > 0)).toEqual([true, true]);
  });

  it('kills a process that ignores being closed', async () => {
    const { create, close, processes } = await start({ ignoresTerm: true });
    await create();
    expect((await close()).body).toEqual({ success: true });
    expect(processes[0].kills).toEqual(['SIGTERM', 'SIGKILL']);
    expect((await close()).status).toBe(404);
  });

  it('kills all terminals of a folder at once', async () => {
    const { base, create, post, cwd, processes } = await start();
    await create();
    await create({ sessionId: 'elsewhere', cwd: folder() });
    const device = await connect(base);
    await device.attach();
    expect((await post('force-kill', { cwd })).body).toEqual({ success: true, killedCount: 1, killedSessionIds: ['term'] });
    expect(await device.next({ t: 'error' })).toMatchObject({ s: 'term', code: 'KILLED', fatal: true });
    expect(processes.map(({ kills }) => kills)).toEqual([['SIGKILL'], []]);
  });

  it('kills one nobody watches or uses for half an hour, and all of them on shutdown', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const { base, create, processes, runtime } = await start();
    await create();
    await create({ sessionId: 'watched' });
    await (await connect(base)).attach('watched');
    vi.advanceTimersByTime(36 * 60_000);
    expect(processes.map(({ kills }) => kills)).toEqual([['SIGKILL'], []]);
    await runtime.shutdown();
    expect(processes[1].kills).toEqual(['SIGKILL']);
  });
});

describe('who may open the terminal socket', () => {
  const signedIn = (principal) => ({ enabled: true, ensureSessionToken: async () => principal });

  it('survives a client that drops the connection while its sign-in is checked', async () => {
    let upgrading;
    let finish;
    const uiAuthController = { enabled: true, ensureSessionToken: (req) => { upgrading = req.socket; return new Promise((resolve) => { finish = resolve; }); } };
    const { base, shells } = await start({ uiAuthController });
    const client = http.get(`${base}/api/terminal/ws`, { headers: { connection: 'Upgrade', upgrade: 'websocket', origin: base } }).on('error', () => {});
    await vi.waitFor(() => expect(upgrading).toBeTruthy());
    client.socket.resetAndDestroy();
    await new Promise((resolve) => upgrading.once('close', resolve));
    finish('client');
    expect(await shells()).toHaveLength(4);
  });

  it('is pinged every half minute, not all the time', async () => {
    const { base } = await start();
    const { socket } = await connect(base);
    let pings = 0;
    socket.on('ping', () => { pings += 1; });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(pings).toBe(0);
  });
  const refusedByTracker = { getGeneration: () => 1, trackLiveConnection: ({ close }) => { close(); return { active: false, end: () => {} }; } };
  const brokenTracker = { getGeneration: () => 1, trackLiveConnection: () => { throw new Error('tracker failed'); } };

  it.each([
    ['this site', (base) => base, {}, 'open'],
    ['an app that sends no origin', () => undefined, {}, 'open'],
    ['another site while sign-in is off', () => 'https://evil.example.com', {}, 403],
    ['another site with a session', () => 'https://evil.example.com', { uiAuthController: signedIn('client') }, 403],
    ['someone not signed in', (base) => base, { uiAuthController: signedIn(null) }, 401],
    ['a session revoked meanwhile', (base) => base, { uiAuthController: signedIn('client'), liveRevocation: refusedByTracker }, 'dropped'],
    ['a session that cannot be tracked', (base) => base, { uiAuthController: signedIn('client'), liveRevocation: brokenTracker }, 500],
  ])('%s', async (_name, originFor, options, expected) => {
    const { base } = await start(options);
    const origin = originFor(base);
    const socket = new WebSocket(`${base.replace('http', 'ws')}/api/terminal/ws`, { headers: origin ? { origin } : {} });
    afterTest(() => socket.terminate());
    expect(await new Promise((resolve) => {
      socket.on('open', () => resolve('open'));
      socket.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      socket.on('error', () => resolve('dropped'));
    })).toBe(expected);
  });
});
