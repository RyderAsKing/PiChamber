import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import { afterTest, daemonError, detail, fakeDaemon, openEvents, row, session, startRoutes } from './routes.test-kit.js';
import { createProjectSandboxManager } from './sandbox/project-sandbox-manager.js';
import { sandboxedFoldersFile } from './sandbox/sandboxed-folders.js';
import { createTrustAskStore } from './sandbox/trust-ask.js';
import { ownWorktreeId, worktreeIdsFile } from './sandbox/worktree-ids.js';
import { createPiDaemonPool, publicDaemonStreamId } from './session-daemon/daemon-pool.js';
import { getPiSessionDirectory } from './session-daemon/session-jsonl.js';
import { createPiUiSettingsStore } from './ui-settings-store.js';

const BOX = publicDaemonStreamId('sandbox:proj-a');
const GIT_ID = 'f'.repeat(40);
const unavailable = (reason) => ({ status: 503, body: { error: { code: 'SANDBOX_UNAVAILABLE', reason } } });
const NOT_INSTALLED = { available: false, code: 'NOT_INSTALLED' };

const daemonAnswers = (extra) => ({
  'sessions.open': (p) => detail(p.sessionId, p.directory),
  'sessions.readPersisted': (p) => detail(p.sessionId, p.directory, { lastSequence: -1, readOnly: true }),
  'sessions.create': (p) => detail('new', p.cwd),
  'sessions.list': (p) => ({ sessions: [row('s1', p.directory)] }),
  'providers.hosts': { hosts: ['api.anthropic.com'] },
  'runtime.health': { state: 'ready', residentSessions: 1 },
  'sessions.release': { released: [], pending: [] },
  ...extra,
});

/** A daemon that runs `sessionId` mid-turn: it lets go of it once `turn.busy` is false. */
const midTurn = (sessionId, streamEpoch) => {
  const turn = { busy: true };
  const release = ({ directories: [directory] }) => {
    const held = [{ sessionId, directory }];
    return { released: turn.busy ? [] : held, pending: turn.busy ? held : [], streamEpoch };
  };
  return { turn, answers: { 'sessions.release': release } };
};

/** The launcher seam: what the probe finds, and nono's profile files. Text holding `nope` is what nono refuses. */
const fakeLauncher = (probeResult = { available: true, version: '0.82.0', capabilities: ['landlock-abi-6'] }) => {
  const paths = { hostKind: 'linux', builtInPath: '/app/nono-profile.json', customPath: '/data/custom.json' };
  const launcher = {
    id: 'nono',
    probes: 0,
    probeResult,
    customProfile: null,
    probe: async () => {
      launcher.probes += 1;
      return launcher.probeResult;
    },
    profile: async () => (launcher.customProfile === null
      ? { ...paths, custom: false, path: paths.builtInPath, content: '{"built":"in"}', hash: 'built-in' }
      : { ...paths, custom: true, path: paths.customPath, content: launcher.customProfile, hash: `custom:${launcher.customProfile}` }),
    saveProfile: async (content) => {
      if (typeof content !== 'string' || content.includes('nope')) throw Object.assign(daemonError('INVALID_SANDBOX_PROFILE'), { messages: ['Group nope not found'] });
      launcher.customProfile = content;
    },
    resetProfile: async () => {
      launcher.customProfile = null;
    },
  };
  return launcher;
};

/**
 * Real settings, folders, routes, pool, and sandbox manager over fake daemons.
 * Project A (proj-a) has a worktree; project B (proj-b) has none.
 */
const setup = async ({ probe, main: mainAnswers, box: boxAnswers, startError, onStart, idleStopMs = 60_000, beforeReconcile, supervisorOptions } = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'pichamber-routes-sandbox-'));
  afterTest(() => rm(root, { recursive: true, force: true }));
  const [dataDir, agentDir, a, b] = ['data', 'agent', 'code/a', 'code/b'].map((path) => join(root, path));
  const worktrees = join(dataDir, 'worktree', GIT_ID);
  const worktree = join(worktrees, 'feature');
  for (const folder of [join(a, '.git'), join(b, '.git'), worktree, agentDir]) await mkdir(folder, { recursive: true });
  await writeFile(join(a, '.git', 'pichamber'), GIT_ID);
  const uiSettingsStore = createPiUiSettingsStore({ file: join(dataDir, 'settings.json') });
  await uiSettingsStore.write({ projects: [{ id: 'proj-a', path: a }, { id: 'proj-b', path: b }] });

  const main = fakeDaemon(daemonAnswers(mainAnswers));
  const pool = createPiDaemonPool({ getMainRuntime: () => main });
  const launcher = fakeLauncher(probe);
  const trustAsk = createTrustAskStore({ dataDir });
  const launched = [];
  const intakes = [];
  const timers = [];
  let clock = 0;
  const manager = createProjectSandboxManager({
    daemonPool: pool,
    uiSettingsStore,
    launcher,
    dataDir,
    agentDir,
    trustAsk,
    idleStopMs,
    getServerPort: () => 3000,
    readRoots: ['/opt/node'],
    tmpParent: dataDir,
    now: () => clock,
    setInterval: (run) => timers.push(run),
    clearInterval: () => {},
    ...(supervisorOptions ? { supervisorOptions } : {}),
    createIntake: ({ socketPath, publish }) => {
      const intake = { socketPath, publish, running: false };
      intakes.push(intake);
      return {
        start: async () => (intake.running = true),
        stop: async () => {
          intake.running = false;
        },
      };
    },
    createSupervisor: async ({ sandbox, launcher: used, ...options }) => {
      const probed = await used.probe();
      if (!probed.available) throw Object.assign(daemonError('SANDBOX_UNAVAILABLE'), { reason: probed.code });
      const daemon = Object.assign(fakeDaemon(daemonAnswers(boxAnswers), 'epoch-box'), {
        sandbox,
        options,
        stopped: false,
        paths: { openUrlSocket: join(root, 'run', `${launched.length}`, 'open-url.sock') },
        start: async () => {
          if (startError) throw daemonError(startError);
          await onStart?.();
        },
        stop: async () => {
          daemon.stopped = true;
        },
      });
      launched.push(daemon);
      return daemon;
    },
  });
  afterTest(() => manager.stop());
  await beforeReconcile?.({ trustAsk, b });
  await manager.reconcile();

  const call = await startRoutes(null, { daemonPool: pool, sandboxManager: manager, uiSettingsStore, trustAsk });
  const moves = [];
  pool.onMove((sessionId, directory) => moves.push([sessionId, directory]));
  const sandbox = (setting, project = 'proj-a') => call('PUT', `/sandbox/projects/${project}`, { mode: 'nono', allowHosts: [], allowLocalPorts: [], extraFolders: [], ...setting });
  return {
    root, dataDir, agentDir, a, b, worktrees, worktree, main, pool, manager, launcher, launched, intakes, moves, trustAsk, uiSettingsStore, call, sandbox,
    turnOff: () => sandbox({ mode: 'off' }),
    open: (id = 's1', directory = a) => call('GET', `/sessions/${id}?directory=${encodeURIComponent(directory)}`),
    prompt: (id = 's1', directory = a, streamEpoch = 'epoch-1') => call('POST', `/sessions/${id}/prompt`, { text: 'hi', streamEpoch, ...(directory ? { directory } : {}) }),
    respond: (body) => call('POST', '/extensions/respond', body),
    defaults: (body) => call('PUT', '/sandbox/defaults', body),
    /** Pi's file for a session: stored under one project's folder, naming a folder in its header. */
    transcript: async (id, storedFor, header = storedFor) => {
      const sessions = getPiSessionDirectory({ cwd: storedFor, agentDir });
      await mkdir(sessions, { recursive: true });
      const file = join(sessions, `2026-01-01_${id}.jsonl`);
      await writeFile(file, `${JSON.stringify({ type: 'session', id, cwd: header, timestamp: '2026-01-01T00:00:00.000Z' })}\n`);
      return file;
    },
    daemons: () => pool.live().map((daemon) => daemon.key).sort(),
    availability: async (index = 0) => (await call('GET', '/sandbox/projects')).body.projects[index].availability,
    tick: async (ms) => {
      clock += ms;
      for (const run of timers) await run();
    },
  };
};

describe('a sandboxed project', () => {
  it('changes nothing while no project is sandboxed', async () => {
    const ctx = await setup();
    expect((await ctx.open()).body.session).toEqual(session('s1', ctx.a));
    expect(ctx.main.commands()).toEqual(['sessions.open']);
    expect([ctx.launched, ctx.launcher.probes]).toEqual([[], 0]);
  });

  it('gives the Files panel its extra folders, except what a sandbox would refuse', async () => {
    const ctx = await setup();
    const [docs, link, inData] = ['docs', 'link', 'to-data'].map((name) => join(ctx.root, name));
    await mkdir(docs);
    await symlink(docs, link);
    await symlink(join(ctx.dataDir, 'worktree'), inData);
    const folder = (path, access = 'read') => ({ path, access });
    const extraFolders = [
      folder(docs), folder(link, 'readWrite'), folder(join(ctx.root, 'gone')),
      folder(ctx.root), folder(ctx.dataDir), folder(join(ctx.agentDir, 'sessions')), folder(inData),
    ];
    const real = await realpath(docs);
    await ctx.sandbox({ extraFolders });
    for (const directory of [ctx.a, join(ctx.a, 'src'), ctx.worktree]) {
      expect(await ctx.manager.extraFoldersFor(directory)).toEqual([folder(real), folder(real, 'readWrite')]);
    }
    for (const directory of [ctx.b, ctx.root, 'code/a', undefined]) expect(await ctx.manager.extraFoldersFor(directory)).toEqual([]);
    // Nothing opens by the old setting while a saved one is being applied.
    const applying = ctx.manager.reconcile();
    expect(await ctx.manager.extraFoldersFor(ctx.a)).toEqual([]);
    await applying;
    expect(await ctx.manager.extraFoldersFor(ctx.a)).toHaveLength(2);
    // The setting is kept while the sandbox is off, but it opens nothing.
    await ctx.call('PUT', '/sandbox/projects/proj-a', { mode: 'off' });
    expect(await ctx.manager.extraFoldersFor(ctx.a)).toEqual([]);
  });

  it('starts its own daemon on first use, with only its own access, and runs its worktrees there', async () => {
    const ctx = await setup();
    const docs = { path: join(ctx.root, 'docs'), access: 'read' };
    const setting = { allowHosts: ['registry.npmjs.org'], allowLocalPorts: [8080], extraFolders: [docs] };
    expect(await ctx.sandbox(setting)).toEqual({
      status: 200,
      body: { project: { projectId: 'proj-a', mode: 'nono', launcher: 'nono', availability: { state: 'available' }, choice: 'nono', ...setting } },
    });
    expect(ctx.launched).toEqual([]);

    expect((await ctx.open('s1')).body.session).toEqual({ ...session('s1', ctx.a), sandboxed: true });
    await ctx.open('s2', ctx.worktree);
    await ctx.open('s3', ctx.b);
    expect(ctx.launched).toHaveLength(1);
    const [box] = ctx.launched;
    expect(box.calls.map((entry) => entry.payload.sessionId)).toEqual(['s1', 's2']);
    expect(ctx.main.sent('sessions.open').map((payload) => payload.sessionId)).toEqual(['s3']);

    expect(box.sandbox.grants).toEqual(expect.arrayContaining([
      { kind: 'readWrite', path: ctx.a },
      { kind: 'readWrite', path: ctx.worktrees },
      { kind: 'readWrite', path: getPiSessionDirectory({ cwd: ctx.worktree, agentDir: ctx.agentDir }) },
      { kind: 'read', path: docs.path },
    ]));
    expect(box.sandbox).toMatchObject({ leaseAgentDir: ctx.agentDir, network: { mode: 'proxy', allowHosts: ['api.anthropic.com', 'registry.npmjs.org'], allowLocalPorts: [8080] } });

    // Its own Open request intake, publishing through that daemon.
    expect(ctx.intakes).toMatchObject([{ socketPath: box.paths.openUrlSocket, running: true }]);
    await ctx.intakes[0].publish({ url: 'https://example.test' });
    expect(box.calls.at(-1)).toEqual({ command: 'openUrl.publish', payload: { url: 'https://example.test' } });
  });

  it('gets its controls, drafts, and project extension choices; Pi\'s own folder stays with the main daemon', async () => {
    const config = { project: { available: true, trusted: true }, packages: [], extensions: [], installFailures: [] };
    const answers = { 'extensions.config.list': config, 'extensions.config.set': config, 'extensions.packages.remove': config };
    const ctx = await setup({
      supervisorOptions: ({ roots } = {}) => ({ port: 3000, roots }),
      main: answers,
      box: { ...answers, 'extensions.control': { ran: true }, 'sessions.discardDraft': { discarded: true } },
    });
    await ctx.sandbox();
    const id = 'a'.repeat(43);
    // A draft has no transcript yet, so the folder the client names decides.
    expect((await ctx.call('POST', '/extensions/control', { sessionId: 'draft', id: 'mode', value: 'fast', directory: ctx.a })).body).toEqual({ ran: true });
    expect((await ctx.call('POST', `/sessions/draft/discard-draft?directory=${ctx.a}`)).body).toEqual({ discarded: true });
    for (const request of [
      ['GET', `/extensions/config?directory=${ctx.a}`],
      ['PUT', `/extensions/config/${id}`, { scope: 'project', state: 'unload', directory: ctx.a }],
      ['PUT', `/extensions/config/${id}`, { scope: 'global', enabled: false, directory: ctx.a }],
      ['DELETE', `/extensions/packages/${id}?directory=${ctx.a}`],
    ]) expect((await ctx.call(...request)).status).toBe(200);

    expect(ctx.launched).toHaveLength(1);
    const [box] = ctx.launched;
    expect(box.commands()).toEqual(['extensions.control', 'sessions.discardDraft', 'extensions.config.list', 'extensions.config.set']);
    expect(box.calls[0].payload).toEqual({ sessionId: 'draft', id: 'mode', value: 'fast' });
    expect(ctx.main.commands().filter((command) => command.startsWith('extensions.'))).toEqual(['extensions.config.set', 'extensions.packages.remove']);
    // The plugin config it is given covers only the folders it owns.
    expect(box.options.roots).toEqual(expect.arrayContaining([ctx.a, ctx.worktrees]));
    expect(box.options.roots.some((folder) => folder.startsWith(ctx.b))).toBe(false);
  });

  it('answers a dialog where its session runs, whatever folder the client names', async () => {
    const ctx = await setup({ main: { 'extensions.respond': { resolved: false } }, box: { 'extensions.respond': { resolved: true } } });
    await ctx.sandbox();
    await ctx.transcript('s9', ctx.a);
    expect((await ctx.respond({ requestId: 'r', sessionId: 's9', value: 'b' })).status).toBe(204);
    expect((await ctx.respond({ requestId: 'r', sessionId: 's9', directory: ctx.b, value: 'b' })).status).toBe(204);
    // The folder only routes: a daemon would refuse one outside its sandbox.
    expect(ctx.launched[0].sent('extensions.respond')).toEqual([{ requestId: 'r', value: 'b' }, { requestId: 'r', value: 'b' }]);
    expect(ctx.main.commands()).not.toContain('extensions.respond');
    // Naming neither reaches main, which holds no dialog of a sandboxed session.
    expect((await ctx.respond({ requestId: 'r', value: 'b' })).status).toBe(404);
  });

  it('is marked in lists, details, and new sessions; other projects are not', async () => {
    const ctx = await setup();
    await ctx.sandbox();
    expect((await ctx.call('GET', `/sessions?directory=${ctx.a}`)).body.sessions[0].session.sandboxed).toBe(true);
    expect((await ctx.call('GET', `/sessions?directory=${ctx.b}`)).body.sessions[0].session).toEqual(session('s1', ctx.b));
    expect((await ctx.call('POST', '/sessions', { cwd: ctx.a })).body.session.sandboxed).toBe(true);
  });

  it('stays in pending input while it runs, and stops once idle with nothing open', async () => {
    let residentSessions = 1;
    const ctx = await setup({ idleStopMs: 10_000, box: { 'runtime.health': () => ({ state: 'ready', residentSessions }), 'sessions.pendingInput': { sessions: [], sequence: 1, streamEpoch: 'epoch-box' } } });
    await ctx.sandbox();
    const events = await openEvents(ctx.call.origin);
    expect(ctx.daemons()).toEqual(['main']);
    await ctx.open();
    const [box] = ctx.launched;
    // The manager listens too, for sign-in failures.
    await vi.waitFor(() => expect(box.open).toHaveLength(2));
    box.emit('session.updated', 1, { sessionId: 's1', directory: ctx.a, title: 'Boxed' });
    expect(await events.until((frames) => frames.length > 0)).toMatchObject([{ stream: BOX, sessionId: 's1', payload: { title: 'Boxed' } }]);
    await ctx.call('GET', '/sessions/pending-input');
    expect(box.commands()).toContain('sessions.pendingInput');

    await ctx.tick(20_000);
    residentSessions = 0;
    await ctx.tick(5_000);
    expect(box.stopped).toBe(false);
    await ctx.tick(10_000);
    expect([box.stopped, ctx.intakes[0].running, ctx.daemons()]).toEqual([true, false, ['main']]);
    await vi.waitFor(() => expect(box.open).toEqual([]));
    expect(ctx.main.open).toHaveLength(1);
    await ctx.open();
    expect(ctx.launched).toHaveLength(2);
  });

  it('is not granted provider hosts on the server\'s own network', async () => {
    const ctx = await setup({ main: { 'providers.hosts': { hosts: ['api.anthropic.com', 'ollama', 'nas.local'] } } });
    await ctx.sandbox();
    expect((await ctx.open()).status).toBe(200);
    expect(ctx.launched[0].sandbox.network.allowHosts).toEqual(['api.anthropic.com']);
  });
});

describe('failing closed', () => {
  // Every request that could run Pi code. Reading transcripts and lists runs none.
  const PI_RUNNING = [
    ['GET', '/sessions/s1/tree?directory=DIR'],
    ['POST', '/sessions', { cwd: 'DIR' }],
    ...['prompt', 'steer', 'follow-up'].map((path) => ['POST', `/sessions/s1/${path}`, { directory: 'DIR', text: 'hi', streamEpoch: 'epoch-1' }]),
    ['POST', '/sessions/s1/bash', { directory: 'DIR', command: 'ls' }],
    ['POST', '/sessions/s1/navigate', { directory: 'DIR', messageId: 'm1' }],
    ['POST', '/sessions/s1/fork', { directory: 'DIR', messageId: 'm1' }],
    ['POST', '/sessions/s1/compact', { directory: 'DIR' }],
    ['POST', '/sessions/s1/model', { directory: 'DIR', providerId: 'p', modelId: 'm' }],
    ['POST', '/sessions/s1/thinking', { directory: 'DIR', level: 'low' }],
    ['POST', '/sessions/s1/discard-draft?directory=DIR'],
    ['POST', '/extensions/respond', { requestId: 'r1', directory: 'DIR', cancelled: true }],
    ['POST', '/extensions/control', { sessionId: 's1', id: 'mode', directory: 'DIR' }],
    ['GET', '/extensions/config?directory=DIR'],
    ['GET', '/resources?directory=DIR'],
  ];

  it('runs nothing on the main daemon when the sandbox cannot run, but still lists and reads sessions', async () => {
    const ctx = await setup({
      probe: { available: false, code: 'NO_LANDLOCK' },
      main: { 'sessions.list': (p) => ({ sessions: [row('s1', p.directory, { live: { lifecycle: 'idle', sequence: 3 }, inputState: { pending: null, sequence: 3 } })], streamEpoch: 'epoch-main' }) },
    });
    expect((await ctx.sandbox()).body.project).toMatchObject({ mode: 'nono', availability: { state: 'unavailable', reason: 'NO_LANDLOCK' } });
    for (const request of PI_RUNNING) {
      const [method, path, body] = JSON.parse(JSON.stringify(request).replaceAll('DIR', ctx.a));
      expect([path, await ctx.call(method, path, body)]).toEqual([path, unavailable('NO_LANDLOCK')]);
    }
    expect(ctx.launched).toEqual([]);
    // Asking main to let go of the project's folders runs no Pi code.
    expect(ctx.main.commands()).toEqual(['sessions.release']);

    // Main's epoch and live state are not this project's, so they are left out.
    const stored = { ...session('s1', ctx.a), sandboxed: true };
    const opened = (await ctx.open()).body;
    expect(opened).toEqual({ session: stored, messages: [], lastSequence: -1, isStreaming: false, lifecycle: 'idle', readOnly: true, readOnlyReason: 'NO_LANDLOCK', stream: BOX });
    expect((await ctx.call('GET', `/sessions/s1/messages?directory=${ctx.a}`)).body).toMatchObject({ readOnly: true, readOnlyReason: 'NO_LANDLOCK', stream: BOX });
    expect((await ctx.call('GET', `/sessions?directory=${ctx.a}`)).body).toEqual({ sessions: [{ session: stored, updatedAt: 2 }], stream: BOX });
    expect(new Set(ctx.main.commands())).toEqual(new Set(['sessions.release', 'sessions.readPersisted', 'sessions.list']));
  });

  it('reports why its daemon could not start, and tries again on Check again', async () => {
    const ctx = await setup({ startError: 'DAEMON_START_TIMEOUT' });
    await ctx.sandbox();
    expect(await ctx.prompt()).toEqual(unavailable('DAEMON_START_TIMEOUT'));
    expect(ctx.main.commands()).not.toContain('sessions.prompt');
    expect(ctx.intakes[0].running).toBe(false);
    expect(await ctx.availability()).toEqual({ state: 'unavailable', reason: 'DAEMON_START_TIMEOUT' });
    await ctx.call('POST', '/sandbox/recheck');
    expect(await ctx.availability()).toEqual({ state: 'available' });
  });

  it('does not start when the main daemon cannot name the provider hosts', async () => {
    const ctx = await setup({ main: { 'providers.hosts': daemonError('DAEMON_UNAVAILABLE') } });
    await ctx.sandbox();
    expect(await ctx.prompt()).toEqual(unavailable('PROVIDER_HOSTS_UNAVAILABLE'));
    expect(ctx.launched).toEqual([]);
  });

  it('refuses to run anything while the settings cannot be read, and recovers with them', async () => {
    const ctx = await setup();
    await ctx.sandbox();
    const { read } = ctx.uiSettingsStore;
    ctx.uiSettingsStore.read = async () => { throw new Error('unreadable'); };
    await expect(ctx.manager.reconcile()).rejects.toThrow();
    expect(await ctx.prompt('s1', ctx.b)).toEqual(unavailable('SANDBOX_SETTINGS_UNREADABLE'));
    expect(ctx.main.commands()).not.toContain('sessions.prompt');
    // The sandbox pages stay reachable so the cause can be seen and fixed.
    expect((await ctx.call('GET', '/sandbox')).status).toBe(200);
    ctx.uiSettingsStore.read = read;
    expect((await ctx.open('s1', ctx.b)).status).toBe(200);
    expect(ctx.manager.needsReconcile()).toBe(false);
  });

  it('applies a stored save before the next Pi command when applying it failed', async () => {
    const ctx = await setup();
    const { register } = ctx.pool;
    ctx.pool.register = () => {
      ctx.pool.register = register;
      throw new Error('register failed');
    };
    expect((await ctx.sandbox()).status).toBe(200);
    expect(ctx.manager.needsReconcile()).toBe(true);
    await ctx.prompt();
    expect(ctx.main.commands()).not.toContain('sessions.prompt');
    expect(ctx.launched).toHaveLength(1);
  });

  it('needs its settings applied before the first request', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pichamber-routes-sandbox-'));
    afterTest(() => rm(root, { recursive: true, force: true }));
    const manager = createProjectSandboxManager({
      daemonPool: createPiDaemonPool({ getMainRuntime: () => null }),
      uiSettingsStore: createPiUiSettingsStore({ file: join(root, 'settings.json') }),
      launcher: fakeLauncher(),
      dataDir: root,
      agentDir: root,
      getServerPort: () => 3000,
      setInterval: () => 0,
      clearInterval: () => {},
    });
    afterTest(() => manager.stop());
    expect(manager.needsReconcile()).toBe(true);
    await manager.reconcile();
    expect(manager.needsReconcile()).toBe(false);
  });

  it('refuses a relative folder while a project is sandboxed', async () => {
    const ctx = await setup();
    await ctx.sandbox();
    expect((await ctx.call('POST', '/sessions', { cwd: 'code/a' })).status).toBe(400);
    expect((await ctx.prompt('s1', './a')).status).toBe(400);
    expect([ctx.main.commands(), ctx.launched]).toEqual([['sessions.release'], []]);
  });

  it('refuses a daemon whose setting changed while it was starting', async () => {
    let finishStart;
    const started = new Promise((resolve) => { finishStart = resolve; });
    const ctx = await setup({ onStart: () => (ctx.launched.length === 1 ? started : undefined) });
    await ctx.sandbox({ allowHosts: ['registry.npmjs.org'] });
    const first = ctx.prompt();
    await vi.waitFor(() => expect(ctx.launched).toHaveLength(1));
    // The host is removed while the daemon that was granted it still starts.
    await ctx.sandbox({ allowHosts: [] });
    finishStart();
    expect(await first).toEqual(unavailable('SANDBOX_SETTING_CHANGED'));
    await ctx.open();
    expect(ctx.launched.map((box) => [box.stopped, box.sandbox.network.allowHosts])).toEqual([[true, ['api.anthropic.com', 'registry.npmjs.org']], [false, ['api.anthropic.com']]]);
  });
});

describe('finding a session\'s project', () => {
  it('goes by where the transcript is stored, not by what the client or the file says', async () => {
    const ctx = await setup({ probe: NOT_INSTALLED, main: { 'sessions.readPersisted': (p) => detail(p.sessionId, ctx.a, { lastSequence: -1, readOnly: true }) } });
    await ctx.sandbox();
    await ctx.transcript('s9', ctx.a);
    // The sandboxed agent can rewrite the header of its own transcript.
    await ctx.transcript('rewritten', ctx.a, ctx.b);
    for (const id of ['s9', 'rewritten']) {
      for (const directory of [undefined, ctx.b]) {
        expect(await ctx.prompt(id, directory)).toEqual(unavailable('NOT_INSTALLED'));
      }
    }
    expect(await ctx.call('GET', '/sessions/s9/tree')).toEqual(unavailable('NOT_INSTALLED'));
    for (const query of ['', `?directory=${ctx.b}`]) {
      expect((await ctx.call('GET', `/sessions/s9${query}`)).body).toMatchObject({ readOnly: true, stream: BOX });
    }
    expect(new Set(ctx.main.commands())).toEqual(new Set(['sessions.release', 'sessions.readPersisted']));
  });

  it('stamps a read without a folder with the stream of the daemon that answered', async () => {
    const ctx = await setup({ box: { 'sessions.open': (p) => detail(p.sessionId, ctx.a) } });
    await ctx.sandbox();
    await ctx.transcript('s9', ctx.a);
    expect((await ctx.call('GET', '/sessions/s9')).body.stream).toBe(BOX);
    expect(ctx.main.commands()).not.toContain('sessions.open');
  });

  it('looks again when the transcript it found is gone or holds another session', async () => {
    const ctx = await setup({ probe: NOT_INSTALLED, main: { 'sessions.tree': { rootId: 's9', nodes: [] } } });
    await ctx.sandbox();
    const file = await ctx.transcript('s9', ctx.a);
    const tree = () => ctx.call('GET', `/sessions/s9/tree?directory=${ctx.b}`);
    for (let attempt = 0; attempt < 2; attempt += 1) expect((await tree()).status).toBe(503);
    await writeFile(file, `${JSON.stringify({ type: 'session', id: 'other', cwd: ctx.a, timestamp: '2026-01-01T00:00:00.000Z' })}\n`);
    expect(ctx.main.sent('sessions.tree')).toHaveLength(0);
    await tree();
    await rm(file);
    await tree();
    expect(ctx.main.sent('sessions.tree')).toHaveLength(2);
  });

  it('is not fooled by a copy a sandboxed project planted', async () => {
    const ctx = await setup({ probe: NOT_INSTALLED });
    await ctx.sandbox();
    await ctx.transcript('sb', ctx.a);
    await ctx.transcript('sb', ctx.b);
    expect(await ctx.manager.directoryForSession('sb')).toBe(ctx.b);
    await ctx.prompt('sb', undefined);
    expect(ctx.main.commands()).toContain('sessions.prompt');
  });

  it('sees through spaces and symlinks in a folder', async () => {
    const ctx = await setup();
    await ctx.sandbox();
    const link = join(ctx.root, 'link-to-a');
    await symlink(ctx.a, link);
    await ctx.call('POST', '/sessions', { cwd: `  ${ctx.a}  ` });
    await ctx.call('POST', '/sessions', { cwd: link });
    await ctx.prompt('s1', ` ${ctx.a}`);
    expect((await ctx.call('GET', `/sessions?directory=${encodeURIComponent(link)}`)).body.stream).toBe(BOX);
    await ctx.call('GET', `/resources?directory=${encodeURIComponent(`${ctx.a} `)}`);
    expect(ctx.launched.map((box) => box.commands())).toEqual([['sessions.create', 'sessions.create', 'sessions.prompt', 'sessions.list', 'resources.list']]);
    expect(ctx.main.commands().filter((command) => /^(sessions\.(?!release)|resources)/.test(command))).toEqual([]);
  });
});

describe('sandbox settings', () => {
  const project = (projectId, mode, choice, extra) => ({
    projectId, mode, launcher: mode === 'off' ? null : mode, availability: { state: mode === 'off' ? 'off' : 'available' }, choice, allowHosts: [], allowLocalPorts: [], extraFolders: [], ...extra,
  });
  const projects = async (ctx) => (await ctx.call('GET', '/sandbox/projects')).body.projects;

  it('lists every project and refuses settings it cannot honour', async () => {
    const ctx = await setup();
    await ctx.sandbox();
    expect(await projects(ctx)).toEqual([project('proj-a', 'nono', 'nono'), project('proj-b', 'off', 'default')]);
    expect(await ctx.sandbox({ allowLocalPorts: [443] })).toEqual({ status: 400, body: { error: { code: 'INVALID_SANDBOX_SETTING', reason: 'REFUSED_PORT' } } });
    expect(await ctx.sandbox({ mode: 'docker' })).toEqual({ status: 400, body: { error: { code: 'INVALID_SANDBOX_SETTING' } } });
    expect((await ctx.sandbox({}, 'missing')).status).toBe(404);
  });

  it('checks the launcher once, and again on request', async () => {
    const ctx = await setup({ probe: NOT_INSTALLED });
    const missing = { launchers: [{ id: 'nono', available: false, reason: 'NOT_INSTALLED' }] };
    expect((await ctx.call('GET', '/sandbox')).body).toEqual(missing);
    ctx.launcher.probeResult = { available: true, version: '0.82.0', capabilities: ['landlock-abi-6'] };
    expect((await ctx.call('GET', '/sandbox')).body).toEqual(missing);
    expect((await ctx.call('POST', '/sandbox/recheck')).body).toEqual({ launchers: [{ id: 'nono', available: true, version: '0.82.0' }] });
  });

  it('sandboxes projects that follow the default, keeps an explicit off, and adds the shared hosts', async () => {
    const ctx = await setup();
    expect((await ctx.call('GET', '/sandbox/defaults')).body).toEqual({ defaults: { mode: 'off', allowHosts: [], acceptedLimits: [] } });
    await ctx.call('PUT', '/sandbox/projects/proj-b', { mode: 'off' });
    expect((await ctx.defaults({ mode: 'nono', allowHosts: ['GitHub.com', 'github.com'] })).body).toEqual({
      defaults: { mode: 'nono', allowHosts: ['github.com'], acceptedLimits: [] },
      projects: [project('proj-a', 'nono', 'default'), project('proj-b', 'off', 'off')],
    });
    await ctx.prompt();
    expect(ctx.launched[0].sandbox.network.allowHosts).toContain('github.com');
    expect(ctx.main.commands()).not.toContain('sessions.prompt');
    await ctx.call('PUT', '/sandbox/projects/proj-a', { mode: 'default', allowHosts: ['registry.npmjs.org'] });
    expect((await projects(ctx))[0]).toEqual(project('proj-a', 'nono', 'default', { allowHosts: ['registry.npmjs.org'] }));
    await ctx.defaults({ mode: 'off' });
    expect((await projects(ctx)).map((entry) => entry.mode)).toEqual(['off', 'off']);
  });

  it('changes only the default a save names, and refuses a malformed one', async () => {
    const ctx = await setup();
    const hosts = ['github.com', 'registry.npmjs.org'];
    await ctx.defaults({ mode: 'nono', allowHosts: ['github.com'] });
    expect((await ctx.defaults({ allowHosts: hosts })).body.defaults).toEqual({ mode: 'nono', allowHosts: hosts, acceptedLimits: [] });
    expect((await ctx.defaults({ mode: 'off' })).body.defaults).toEqual({ mode: 'off', allowHosts: hosts, acceptedLimits: [] });
    for (const bad of [undefined, { note: 'x' }, { mode: 'default' }, { mode: 'nono', allowHosts: 'github.com' }, { acceptedLimits: ['EVERYTHING'] }]) {
      expect([bad, (await ctx.defaults(bad)).status]).toEqual([bad, 400]);
    }
  });

  it('cannot be changed by an ordinary settings write', async () => {
    const ctx = await setup({ probe: NOT_INSTALLED });
    const defaultMode = async () => (await ctx.call('GET', '/sandbox/defaults')).body.defaults.mode;
    await ctx.uiSettingsStore.write({ sandboxDefaults: { mode: 'nono', allowHosts: [] } });
    expect(await defaultMode()).toBe('off');
    await ctx.defaults({ mode: 'nono' });
    await ctx.sandbox();
    await ctx.call('PUT', '/ui-settings', { sandboxDefaults: { mode: 'off', allowHosts: [] }, projects: [{ id: 'proj-b', path: ctx.b }, { id: 'proj-a', path: ctx.a }] });
    expect(await defaultMode()).toBe('nono');
    expect(await ctx.prompt()).toEqual(unavailable('NOT_INSTALLED'));
  });

  it('runs nothing on a host with limits until every one is accepted, and stops when acceptance is withdrawn', async () => {
    const limits = ['UNIX_SOCKETS', 'PROXY_PORT'];
    const ctx = await setup({ probe: { available: true, version: '0.82.0', capabilities: ['landlock-abi-7'], limits } });
    const status = async () => (await ctx.call('GET', '/sandbox')).body.launchers;
    const refused = unavailable('SANDBOX_LIMITS_NOT_ACCEPTED');
    await ctx.sandbox();
    expect(await status()).toEqual([{ id: 'nono', available: true, version: '0.82.0', limits, limitsAccepted: false }]);
    for (const acceptedLimits of [[], ['UNIX_SOCKETS']]) {
      const { projects: [first] } = (await ctx.defaults({ acceptedLimits })).body;
      expect(first.availability).toEqual({ state: 'unavailable', reason: 'SANDBOX_LIMITS_NOT_ACCEPTED' });
      expect(await ctx.prompt()).toEqual(refused);
    }
    expect(ctx.launched).toEqual([]);
    const accepted = (await ctx.defaults({ acceptedLimits: ['PROXY_PORT', 'UNIX_SOCKETS'] })).body;
    expect([accepted.defaults.acceptedLimits, accepted.projects[0].availability, (await status())[0].limitsAccepted]).toEqual([limits, { state: 'available' }, true]);
    await ctx.open();
    await ctx.defaults({ acceptedLimits: [] });
    expect(await ctx.prompt()).toEqual(refused);
    expect(ctx.launched.map((box) => box.stopped)).toEqual([true]);
  });

  it('shows, saves, and resets the sandbox profile, replacing the daemon only when it changed', async () => {
    const ctx = await setup();
    const paths = { launcher: 'nono', builtInPath: '/app/nono-profile.json', customPath: '/data/custom.json' };
    const builtIn = { profile: { ...paths, custom: false, path: paths.builtInPath, content: '{"built":"in"}' } };
    expect((await ctx.call('GET', '/sandbox/profile')).body).toEqual(builtIn);
    await ctx.sandbox();
    const started = async () => {
      expect((await ctx.open()).status).toBe(200);
      return ctx.launched.length;
    };
    expect(await started()).toBe(1);
    expect(await ctx.call('PUT', '/sandbox/profile', { content: '{"nope":1}' })).toEqual({ status: 400, body: { error: { code: 'INVALID_SANDBOX_PROFILE', messages: ['Group nope not found'] } } });
    expect((await ctx.call('PUT', '/sandbox/profile', {})).status).toBe(400);
    await ctx.manager.checkIdle();
    expect(await started()).toBe(1);
    expect((await ctx.call('PUT', '/sandbox/profile', { content: '{"mine":1}' })).body).toEqual({ profile: { ...paths, custom: true, path: paths.customPath, content: '{"mine":1}' } });
    expect(await started()).toBe(2);
    ctx.launcher.customProfile = '{"edited":"by hand"}';
    await ctx.manager.checkIdle();
    expect(await started()).toBe(3);
    expect((await ctx.call('DELETE', '/sandbox/profile')).body).toEqual(builtIn);
    expect(await started()).toBe(4);
  });
});

describe('switching a project between daemons', () => {
  it('moves idle sessions at once and a busy one when its turn ends', async () => {
    const { turn, answers } = midTurn('busy', 'epoch-main');
    const ctx = await setup({
      main: {
        'sessions.release': (p) => ({ ...answers['sessions.release'](p), ...(turn.busy ? { released: [{ sessionId: 'idle', directory: p.directories[0] }] } : {}) }),
        'sessions.list': (p) => ({ sessions: [row('busy', p.directory, { live: { lifecycle: 'busy', sequence: 7 } }), row('idle', p.directory)], streamEpoch: 'epoch-main' }),
      },
      box: { 'sessions.list': (p) => ({ sessions: [row('busy', p.directory), row('idle', p.directory)], streamEpoch: 'epoch-box' }) },
    });
    const list = async () => (await ctx.call('GET', `/sessions?directory=${ctx.a}`)).body.sessions;
    await ctx.sandbox();
    expect(ctx.main.sent('sessions.release')[0].directories).toEqual([ctx.a, ctx.worktrees]);
    // Clients refetch both: one from its new daemon, one to learn it will switch.
    expect(ctx.moves.map(([id]) => id).sort()).toEqual(['busy', 'idle']);
    expect(await list()).toEqual([
      row('busy', ctx.a, { session: { ...session('busy', ctx.a), pendingSwitch: { to: 'nono' } }, live: { lifecycle: 'busy', sequence: 7 }, stream: 'main', streamEpoch: 'epoch-main' }),
      row('idle', ctx.a, { session: { ...session('idle', ctx.a), sandboxed: true } }),
    ]);

    // Reading and stopping it reach the daemon running it; new work waits.
    const opened = (await ctx.open('busy')).body;
    expect([opened.session.pendingSwitch, opened.stream]).toEqual([{ to: 'nono' }, undefined]);
    expect((await ctx.call('POST', '/sessions/busy/abort', { directory: ctx.a })).status).toBe(204);
    expect(ctx.main.commands()).toEqual(expect.arrayContaining(['sessions.open', 'sessions.abort']));
    expect(await ctx.prompt('busy')).toEqual({ status: 409, body: { error: { code: 'SESSION_IN_USE', reason: 'SESSION_SWITCHING' } } });
    expect(ctx.main.commands()).not.toContain('sessions.prompt');

    turn.busy = false;
    ctx.moves.length = 0;
    await ctx.tick(1_000);
    expect(ctx.moves).toEqual([['busy', ctx.a]]);
    expect(await list()).toEqual(['busy', 'idle'].map((id) => row(id, ctx.a, { session: { ...session(id, ctx.a), sandboxed: true } })));
    expect(ctx.pool.drainingFor(ctx.a)).toEqual([]);
    expect((await ctx.open('busy')).body.stream).toBe(BOX);
  });

  it('turning it off lets a busy session finish, then stops the sandbox and asks for trust again', async () => {
    const { turn, answers } = midTurn('s1', 'epoch-box');
    const ctx = await setup({ box: { ...answers, 'extensions.respond': (p) => ({ resolved: p.requestId === 'in-box' }) }, main: { 'extensions.respond': { resolved: false } } });
    await ctx.sandbox();
    await ctx.open();
    const [box] = ctx.launched;
    ctx.moves.length = 0;
    expect((await ctx.turnOff()).body.project).toMatchObject({ mode: 'off', availability: { state: 'off' } });
    expect(ctx.main.sent('settings.set')).toEqual([ctx.a, ctx.worktree].map((directory) => ({ scope: 'project', directory, trust: null })));
    expect(await ctx.trustAsk.list()).toEqual([ctx.a, ctx.worktree]);

    expect([box.stopped, ctx.moves]).toEqual([false, [['s1', ctx.a]]]);
    const opened = (await ctx.open()).body;
    expect([opened.session, opened.stream]).toEqual([{ ...session('s1', ctx.a), sandboxed: true, pendingSwitch: { to: 'off' } }, BOX]);
    expect((await ctx.respond({ requestId: 'in-box', directory: ctx.a, cancelled: true })).status).toBe(204);
    // Other sessions already run in the main daemon.
    expect((await ctx.open('s2')).body.session).toEqual(session('s2', ctx.a));

    turn.busy = false;
    await ctx.tick(1_000);
    await vi.waitFor(() => expect(ctx.daemons()).toEqual(['main']));
    expect([box.stopped, ctx.intakes[0].running]).toEqual([true, false]);
    expect((await ctx.open()).body.session).toEqual(session('s1', ctx.a));
  });

  it('answers the dialog of a session still finishing in the main daemon there, without starting the sandbox', async () => {
    const ctx = await setup({ probe: NOT_INSTALLED, main: { ...midTurn('busy', 'epoch-main').answers, 'extensions.respond': (p) => ({ resolved: p.requestId === 'in-main' }) } });
    await ctx.sandbox();
    expect((await ctx.respond({ requestId: 'in-main', directory: ctx.a, cancelled: true })).status).toBe(204);
    expect((await ctx.respond({ requestId: 'in-main', sessionId: 'busy', directory: ctx.a, value: 'a' })).status).toBe(204);
    // Named, the session can hold its dialog nowhere else; unnamed, the folder's owner is asked too.
    expect((await ctx.respond({ requestId: 'answered', sessionId: 'busy', directory: ctx.a, cancelled: true })).status).toBe(404);
    expect(await ctx.respond({ requestId: 'unknown', directory: ctx.a, cancelled: true })).toEqual(unavailable('NOT_INSTALLED'));
    expect(ctx.launched).toEqual([]);
  });

  it('switching back before a session moved cancels its switch', async () => {
    const inMain = await setup({ main: midTurn('busy', 'epoch-main').answers });
    await inMain.sandbox();
    inMain.moves.length = 0;
    await inMain.turnOff();
    expect([inMain.moves, inMain.pool.drainingFor(inMain.a)]).toEqual([[['busy', inMain.a]], []]);
    expect((await inMain.open('busy')).body.session).toEqual(session('busy', inMain.a));
    await inMain.prompt('busy');
    expect(inMain.main.commands()).toContain('sessions.prompt');
    const releases = inMain.main.sent('sessions.release').length;
    await inMain.tick(1_000);
    expect(inMain.main.sent('sessions.release')).toHaveLength(releases);

    // Also while the main daemon is still answering what it holds.
    let answer;
    const late = await setup({ main: midTurn('busy', 'epoch-main').answers });
    await late.sandbox();
    const held = await late.main.answers['sessions.release']({ directories: [late.a] });
    late.main.answers['sessions.release'] = () => new Promise((resolve) => { answer = () => resolve(held); });
    const check = late.tick(1_000);
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    await late.turnOff();
    answer();
    await check;
    expect((await late.prompt('busy')).body).not.toMatchObject({ error: { reason: 'SESSION_SWITCHING' } });
    expect(late.main.commands()).toContain('sessions.prompt');

    const inBox = await setup({ box: midTurn('s1', 'epoch-box').answers });
    await inBox.sandbox();
    await inBox.open();
    await inBox.turnOff();
    await inBox.sandbox();
    const { session: inBoxSession, stream } = (await inBox.open()).body;
    expect([inBoxSession, stream]).toEqual([{ ...session('s1', inBox.a), sandboxed: true }, BOX]);
  });

  it('two overlapping saves end on the last one stored', async () => {
    const ctx = await setup();
    await ctx.sandbox();
    expect((await Promise.all([ctx.turnOff(), ctx.sandbox()])).map((answer) => answer.status)).toEqual([200, 200]);
    await ctx.prompt();
    expect(ctx.main.commands()).not.toContain('sessions.prompt');
    expect(ctx.launched.at(-1).commands()).toContain('sessions.prompt');
  });

  it('keeps a daemon that holds a busy session through failed checks', async () => {
    const { turn, answers } = midTurn('s1', 'epoch-box');
    const ctx = await setup({ box: answers });
    await ctx.sandbox();
    await ctx.open();
    await ctx.turnOff();
    const [box] = ctx.launched;
    box.answers['sessions.release'] = daemonError('DAEMON_TIMEOUT');
    for (let check = 0; check < 5; check += 1) await ctx.tick(1_000);
    expect(box.stopped).toBe(false);
    turn.busy = false;
    box.answers['sessions.release'] = answers['sessions.release'];
    await ctx.tick(1_000);
    expect(box.stopped).toBe(true);
  });

  it('does not believe a sandbox daemon that claims another project\'s session', async () => {
    let held = ['s1', 'sb'];
    const ctx = await setup({ box: { 'sessions.release': (p) => ({ released: [], pending: held.map((sessionId) => ({ sessionId, directory: p.directories[0] })), streamEpoch: 'epoch-box' }) } });
    await ctx.transcript('sb', ctx.b);
    await ctx.sandbox();
    await ctx.open();
    await ctx.turnOff();
    await vi.waitFor(() => expect(ctx.manager.drainingSession('s1')).toBeTruthy());
    expect(ctx.manager.drainingSession('sb')).toBeNull();
    expect(await ctx.manager.sessionOnDaemon('sandbox:proj-a', 'sb', ctx.a)).toBe(false);
    expect(await ctx.manager.sessionOnDaemon('sandbox:proj-a', 's1', ctx.a)).toBe(true);
    await ctx.prompt('sb', ctx.b);
    expect(ctx.main.commands()).toContain('sessions.prompt');
    expect(ctx.launched[0].commands()).not.toContain('sessions.prompt');
    // Nor does the claim keep the old daemon alive.
    held = ['sb'];
    await ctx.tick(1_000);
    await vi.waitFor(() => expect([ctx.daemons(), ctx.launched[0].stopped]).toEqual([['main'], true]));
  });

  it('tells the main daemon to stay out of the project before asking it to let go', async () => {
    let recorded;
    const ctx = await setup({
      main: {
        'sessions.release': () => {
          recorded ??= JSON.parse(readFileSync(sandboxedFoldersFile(ctx.dataDir), 'utf8')).directories;
          return { released: [], pending: [] };
        },
      },
    });
    await ctx.sandbox();
    expect(recorded).toEqual([ctx.a, ctx.worktrees].sort());
    await ctx.turnOff();
    expect(JSON.parse(await readFile(sandboxedFoldersFile(ctx.dataDir), 'utf8')).directories).toEqual([]);
  });

  it('accepts a send made just before the move, for that session and epoch only', async () => {
    const ctx = await setup({
      main: { 'sessions.release': (p) => ({ released: [{ sessionId: 's1', directory: p.directories[0] }], pending: [], streamEpoch: 'epoch-main' }) },
      box: {
        'runtime.health': { state: 'ready', residentSessions: 1, streamEpoch: 'epoch-box' },
        'sessions.prompt': (p) => (p.streamEpoch === 'epoch-box' ? { accepted: true, messageId: 'm1' } : daemonError('STALE_STREAM_EPOCH')),
      },
    });
    await ctx.sandbox();
    expect((await ctx.prompt('s1', ctx.a, 'epoch-main')).status).toBe(202);
    expect((await ctx.prompt('s1', ctx.a, 'epoch-older')).status).toBe(409);
    expect((await ctx.prompt('s2', ctx.a, 'epoch-main')).status).toBe(409);
  });

  it('looks up a send receipt in the daemon still running the session', async () => {
    const receipt = { status: 'accepted', receipt: { messageId: 'm1' } };
    const ctx = await setup({ main: { ...midTurn('s1', 'epoch-main').answers, 'sessions.sendReceipt': receipt } });
    await ctx.sandbox();
    expect((await ctx.call('POST', `/sessions/s1/send-receipt?directory=${ctx.a}`, { kind: 'prompt', operationId: 'op-1', streamEpoch: 'epoch-main' })).body).toEqual(receipt);
    expect(ctx.launched).toEqual([]);
  });

  describe('trust', () => {
    it('is asked again even when recording it failed or the server restarted, and only once', async () => {
      const ctx = await setup({ beforeReconcile: ({ trustAsk, b }) => trustAsk.add([b]) });
      const resets = () => ctx.main.sent('settings.set').map((payload) => payload.directory);
      expect(resets()).toEqual([ctx.b]);
      await ctx.sandbox();
      const { add } = ctx.trustAsk;
      ctx.trustAsk.add = async () => {
        ctx.trustAsk.add = add;
        throw new Error('disk full');
      };
      await ctx.turnOff();
      expect(await ctx.trustAsk.list()).toEqual([ctx.b]);
      await ctx.tick(1_000);
      expect((await ctx.trustAsk.list()).sort()).toEqual([ctx.a, ctx.b, ctx.worktree].sort());
      await ctx.manager.reconcile();
      expect(resets()).toEqual([ctx.b, ctx.a, ctx.worktree]);
    });

    it('is settled by an explicit decision', async () => {
      const ctx = await setup({ main: { 'settings.set': { global: {}, project: { trusted: true } } } });
      await ctx.sandbox();
      await ctx.turnOff();
      await ctx.call('PUT', '/settings/pi', { scope: 'project', directory: ctx.a, trust: true });
      expect(await ctx.trustAsk.list()).toEqual([ctx.worktree]);
    });
  });
});

describe('replacing a running sandbox daemon', () => {
  const saveModels = (ctx) => ctx.call('PUT', '/providers/local/models', { models: [] });
  const main = { 'providers.models.set': { config: null } };

  it('after a models save lets a busy session finish in the old one, and never reuses its key', async () => {
    const { turn, answers } = midTurn('s1', 'epoch-box');
    const ctx = await setup({ main, box: answers });
    await ctx.sandbox();
    await ctx.open();
    ctx.moves.length = 0;
    expect((await saveModels(ctx)).status).toBe(200);
    await vi.waitFor(() => expect(ctx.manager.drainingSession('s1')).toBeTruthy());
    // Not a mode switch, so nothing says it is waiting to move.
    const { session: held, stream } = (await ctx.open()).body;
    expect([held, stream]).toEqual([{ ...session('s1', ctx.a), sandboxed: true }, BOX]);
    await ctx.open('s2');
    expect(ctx.launched.map((box) => [box.stopped, box.sent('sessions.open').map((payload) => payload.sessionId)])).toEqual([[false, ['s1', 's1']], [false, ['s2']]]);
    turn.busy = false;
    await ctx.tick(1_000);
    expect([ctx.launched[0].stopped, ctx.moves, ctx.daemons()]).toEqual([true, [['s1', ctx.a]], ['main', 'sandbox:proj-a:1']]);

    // Off and on mid-turn: the draining daemon keeps the second key, the project gets the free first one.
    turn.busy = true;
    await ctx.turnOff();
    await ctx.sandbox();
    await ctx.open('s2');
    expect(ctx.daemons()).toEqual(['main', 'sandbox:proj-a', 'sandbox:proj-a:1']);
    // Replaced again, the draining daemon's key is skipped.
    await saveModels(ctx);
    await vi.waitFor(() => expect(ctx.launched[2].commands()).toContain('sessions.release'));
    await ctx.open('s3');
    expect(ctx.launched[1].stopped).toBe(false);
    expect(ctx.daemons()).toEqual(['main', 'sandbox:proj-a', 'sandbox:proj-a:1', 'sandbox:proj-a:2']);
  });

  it('happens when a Pi config file changes on disk', async () => {
    const ctx = await setup();
    const models = join(ctx.agentDir, 'models.json');
    await writeFile(models, '{}');
    await ctx.sandbox();
    await ctx.open();
    await ctx.tick(60_000);
    expect(ctx.launched[0].stopped).toBe(false);
    await writeFile(`${models}.tmp`, '{"providers":{}}');
    await rename(`${models}.tmp`, models);
    await ctx.tick(60_000);
    expect(ctx.launched[0].stopped).toBe(true);
    await ctx.open();
    expect(ctx.launched).toHaveLength(2);
  });

  it('happens for a worktree it was not granted', async () => {
    const ctx = await setup();
    await ctx.sandbox();
    await ctx.open();
    const added = join(ctx.worktrees, 'second');
    await mkdir(added);
    await ctx.open('s2', added);
    expect(ctx.launched.map((box) => box.stopped)).toEqual([true, false]);
    expect(ctx.launched[1].sandbox.grants).toContainEqual({ kind: 'readWrite', path: getPiSessionDirectory({ cwd: added, agentDir: ctx.agentDir }) });
  });

  it('after a changed setting drains it instead of cutting it off', async () => {
    const ctx = await setup({ box: midTurn('s1', 'epoch-box').answers });
    await ctx.sandbox();
    await ctx.open();
    await ctx.sandbox({ allowHosts: ['registry.npmjs.org'] });
    await ctx.open('s2');
    expect(ctx.launched.map((box) => [box.stopped, box.sandbox.network.allowHosts.includes('registry.npmjs.org')])).toEqual([[false, false], [false, true]]);
  });
});

describe('sign-in tokens', () => {
  it('are refreshed by the main daemon before a start, which does not make the new daemon stale', async () => {
    const ctx = await setup({
      main: {
        'providers.oauth.refresh': async () => {
          const auth = join(ctx.agentDir, 'auth.json');
          await writeFile(`${auth}.tmp`, '{"anthropic":{"type":"oauth"}}');
          await rename(`${auth}.tmp`, auth);
          return {};
        },
      },
    });
    await ctx.sandbox();
    await ctx.open();
    // Both name the sandboxed folders, so main starts no runtime there to answer.
    const exclude = [ctx.a, ctx.worktrees];
    expect(ctx.main.calls.filter((entry) => entry.command.startsWith('providers.'))).toEqual([
      { command: 'providers.oauth.refresh', payload: { minValidityMs: 30 * 60_000, exclude } },
      { command: 'providers.hosts', payload: { exclude } },
    ]);
    await ctx.tick(60_000);
    expect(ctx.launched[0].stopped).toBe(false);
  });

  it('do not block a start when they cannot be refreshed', async () => {
    const ctx = await setup({ main: { 'providers.oauth.refresh': daemonError('UNKNOWN_COMMAND') } });
    await ctx.sandbox();
    expect((await ctx.open()).status).toBe(200);
  });

  // The manager recognises Pi's own error text. Take it from the pi-ai the Pi
  // SDK loads, so a rewording upstream fails this test.
  const piErrors = async () => {
    let sdk = await realpath(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')));
    while (!sdk.endsWith('/pi-coding-agent')) sdk = dirname(sdk);
    const { refreshStoredOAuthCredential } = await import(pathToFileURL(join(dirname(sdk), 'pi-ai', 'dist', 'auth', 'resolve.js')).href);
    const refuse = { refresh: async () => { throw new Error('invalid_grant'); } };
    const failure = (credentials) => refreshStoredOAuthCredential(credentials, 'anthropic', refuse, () => true, new AbortController().signal)
      .then(() => { throw new Error('pi-ai did not fail the refresh'); }, (error) => error.message);
    return [
      await failure({ modify: async (_id, update) => update({ type: 'oauth', expires: 0 }) }),
      // auth.json is read-only in the sandbox.
      await failure({ modify: async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } }),
    ];
  };

  it('that a sandboxed turn could not refresh are refreshed by main, and the daemon is replaced', async () => {
    const messages = await piErrors();
    expect(messages).toEqual([expect.stringMatching(/^OAuth refresh failed for anthropic\b/), expect.stringMatching(/^Credential store modify failed for anthropic\b/)]);
    for (const message of messages) {
      let refreshes = 0;
      const ctx = await setup({
        main: {
          'providers.oauth.refresh': async () => {
            refreshes += 1;
            if (refreshes > 1) await writeFile(join(ctx.agentDir, 'auth.json'), `{"refresh":${refreshes}}`);
            return {};
          },
        },
      });
      await ctx.sandbox();
      await ctx.open();
      const [box] = ctx.launched;
      await vi.waitFor(() => expect(box.open).toHaveLength(1));
      box.emit('session.error', 3, { code: 'ASSISTANT_ERROR', message: 'Rate limited' });
      box.emit('session.error', 4, { code: 'ASSISTANT_ERROR', message });
      await vi.waitFor(() => expect(box.stopped).toBe(true));
      expect(refreshes).toBe(2);
      await ctx.open();
      expect(ctx.launched).toHaveLength(2);
    }
  });
});

describe('a sandboxed project\'s worktrees', () => {
  const remembered = async (ctx) => JSON.parse(await readFile(worktreeIdsFile(ctx.dataDir), 'utf8')).projects;
  const writeId = (project, id) => writeFile(join(project, '.git', 'pichamber'), id);

  it('go in a folder of its own when it had none, whatever id the agent writes', async () => {
    const ctx = await setup();
    await ctx.sandbox({}, 'proj-b');
    const id = ownWorktreeId(ctx.b);
    expect(await remembered(ctx)).toEqual({ [ctx.b]: id });
    await writeId(ctx.b, 'e'.repeat(40));
    const added = join(ctx.dataDir, 'worktree', id, 'feature');
    await mkdir(added, { recursive: true });
    await ctx.prompt('s1', added);
    expect(ctx.main.commands()).not.toContain('sessions.prompt');
    expect(ctx.launched[0].sandbox.grants).toContainEqual({ kind: 'readWrite', path: dirname(added) });
  });

  it('stay its own when the id file is rewritten or deleted, and no others are taken', async () => {
    const ctx = await setup();
    await ctx.sandbox();
    const foreign = join(ctx.dataDir, 'worktree', 'a'.repeat(40), 'x');
    await mkdir(foreign, { recursive: true });
    for (const change of [() => writeId(ctx.a, 'a'.repeat(40)), () => rm(join(ctx.a, '.git', 'pichamber'))]) {
      await change();
      await ctx.manager.reconcile();
      expect([ctx.manager.sandboxFor(ctx.worktree), ctx.manager.sandboxFor(foreign)]).toEqual([{ launcher: 'nono' }, null]);
    }
    expect(await remembered(ctx)).toEqual({ [ctx.a]: GIT_ID });
  });

  it('are kept apart from another clone\'s, and run nothing while still in the shared folder', async () => {
    const ctx = await setup();
    // B is a second clone of A's repository, so both files name one id.
    await writeId(ctx.b, GIT_ID);
    const mine = join(ctx.worktrees, 'mine');
    await mkdir(mine);
    await writeFile(join(mine, '.git'), `gitdir: ${join(ctx.a, '.git', 'worktrees', 'mine')}\n`);
    await writeFile(join(ctx.worktree, '.git'), `gitdir: ${join(ctx.b, '.git', 'worktrees', 'feature')}\n`);
    await ctx.sandbox();
    const own = join(ctx.dataDir, 'worktree', ownWorktreeId(ctx.a));
    await mkdir(join(own, 'new'), { recursive: true });
    expect(await ctx.availability()).toEqual({ state: 'available' });
    expect([mine, join(own, 'new'), ctx.worktree].map((folder) => ctx.manager.sandboxFor(folder))).toEqual([{ launcher: 'nono' }, { launcher: 'nono' }, null]);

    expect(await ctx.prompt('s1', mine)).toEqual(unavailable('SANDBOX_WORKTREE_OUTSIDE_FOLDER'));
    expect(ctx.main.commands()).not.toContain('sessions.prompt');
    // Its sessions are still listed, by the main daemon.
    expect((await ctx.call('GET', `/sessions?directory=${mine}`)).status).toBe(200);
    expect(ctx.launched).toEqual([]);

    await ctx.open();
    const granted = ctx.launched[0].sandbox.grants.map((grant) => grant.path);
    expect(granted).toContain(own);
    expect(granted.filter((path) => path.startsWith(ctx.worktrees))).toEqual([]);
    await ctx.prompt('s2', ctx.worktree);
    expect(ctx.main.commands()).toContain('sessions.prompt');
  });

  it('run nothing while the record of ids cannot be read', async () => {
    const ctx = await setup();
    const id = 'e'.repeat(40);
    await writeId(ctx.b, id);
    const claimed = join(ctx.dataDir, 'worktree', id, 'feature');
    await mkdir(claimed, { recursive: true });
    const record = worktreeIdsFile(ctx.dataDir);
    await mkdir(dirname(record), { recursive: true });
    await writeFile(record, '{');
    await ctx.sandbox({}, 'proj-b');
    expect(await ctx.availability(1)).toEqual({ state: 'unavailable', reason: 'SANDBOX_WORKTREE_IDS_UNREADABLE' });
    for (const directory of [ctx.b, claimed]) expect(await ctx.prompt('s1', directory)).toEqual(unavailable('SANDBOX_WORKTREE_IDS_UNREADABLE'));
    expect(ctx.main.commands()).not.toContain('sessions.prompt');
    await rm(record);
    await ctx.manager.reconcile();
    await ctx.prompt('s1', ctx.b);
    expect(ctx.launched).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('do not wait on an id file the agent turned into a FIFO', async () => {
    const ctx = await setup();
    execFileSync('mkfifo', [join(ctx.b, '.git', 'pichamber')]);
    const saved = await Promise.race([ctx.sandbox({}, 'proj-b'), new Promise((resolve) => setTimeout(() => resolve('stuck'), 3_000))]);
    expect(saved.status).toBe(200);
    expect(ctx.manager.sandboxFor(ctx.b)).toEqual({ launcher: 'nono' });
  });
});
