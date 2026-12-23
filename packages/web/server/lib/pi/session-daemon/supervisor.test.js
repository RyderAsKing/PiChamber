import { afterEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getPiSessionDirectory } from './session-jsonl.js';
import { requestSessionDaemon } from './ipc-client.js';
import { createPiSessionDaemonSupervisor } from './supervisor.js';

// Each daemon socket lives at
// <root>/runtime/pichamber/pi-daemons/<profile>/daemon.sock, and Unix socket
// paths stop at 103 bytes on macOS (107 on Linux). The suffix below the
// temporary directory takes up to 68 bytes ('/pi-sv-XXXXXX' plus
// '/runtime/pichamber/pi-daemons/web-dev-p3000/daemon.sock'), so a longer
// TMPDIR, such as macOS's /var/folders path, falls back to /tmp.
const FIXTURE_TMPDIR_BUDGET = 103 - 68;
const fixtureTmpdir = () => (process.platform === 'win32' || tmpdir().length <= FIXTURE_TMPDIR_BUDGET
  ? tmpdir()
  : '/tmp');
const makeFixtureRoot = () => mkdtemp(join(fixtureTmpdir(), 'pi-sv-'));

const waitForExit = async (pid) => {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error?.code === 'ESRCH') return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('The daemon process did not exit.');
};

describe('Pi session daemon supervisor', () => {
  let supervisor;

  afterEach(async () => {
    await supervisor?.stop().catch(() => {});
    supervisor = undefined;
  });

  it('recovers a forced daemon crash during the next health probe', async () => {
    const root = await makeFixtureRoot();
    const cwd = join(root, 'project');
    const agentDir = join(root, 'agent');
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    const env = {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: join(root, 'data'),
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    };

    supervisor = createPiSessionDaemonSupervisor({ env, cwd });
    await supervisor.start();
    const state = JSON.parse(await readFile(supervisor.paths.stateFile, 'utf8'));
    process.kill(state.pid, 'SIGKILL');
    await waitForExit(state.pid);

    await expect(supervisor.health()).resolves.toMatchObject({ state: 'ready' });
  }, 20_000);

  it('reports malformed Pi session JSONL as a stable startup failure', async () => {
    const root = await makeFixtureRoot();
    const cwd = join(root, 'project');
    const agentDir = join(root, 'agent');
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    const sessionDirectory = getPiSessionDirectory({ cwd, agentDir });
    await mkdir(sessionDirectory, { recursive: true });
    await writeFile(join(sessionDirectory, 'corrupt.jsonl'), '{"type":"session"}\nnot-json\n');
    const env = {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: join(root, 'data'),
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    };

    supervisor = createPiSessionDaemonSupervisor({ env, cwd });
    await expect(supervisor.start()).rejects.toMatchObject({ code: 'MALFORMED_SESSION_JSONL' });
    await expect(supervisor.health()).resolves.toMatchObject({
      state: 'unavailable',
      error: { code: 'MALFORMED_SESSION_JSONL' },
    });
  }, 20_000);

  it('answers a non-waiting health probe with DAEMON_STARTING during the first start, then ready', async () => {
    const root = await makeFixtureRoot();
    const cwd = join(root, 'project');
    const agentDir = join(root, 'agent');
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    const env = {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: join(root, 'data'),
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    };

    supervisor = createPiSessionDaemonSupervisor({ env, cwd });
    let startSettled = false;
    const starting = supervisor.start().finally(() => { startSettled = true; });
    const startedAt = Date.now();
    await expect(supervisor.health({ waitForStart: false })).resolves.toEqual({
      state: 'unavailable',
      protocolVersion: 1,
      error: { code: 'DAEMON_STARTING' },
    });
    // It answered without joining the start.
    expect(startSettled).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(1_000);

    await expect(starting).resolves.toMatchObject({ state: 'ready' });
    await expect(supervisor.health({ waitForStart: false })).resolves.toMatchObject({
      state: 'ready',
      streamEpoch: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
  }, 20_000);

  it('answers DAEMON_STARTING to the non-waiting probe that begins the first start, and waits for later starts', async () => {
    const root = await makeFixtureRoot();
    const cwd = join(root, 'project');
    const agentDir = join(root, 'agent');
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    const env = {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: join(root, 'data'),
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    };

    // A server that ran here before left its daemon credential behind, so a
    // probe ahead of the new server's own start() can begin the start.
    const earlier = createPiSessionDaemonSupervisor({ env, cwd });
    await earlier.start();
    await earlier.stop();
    supervisor = createPiSessionDaemonSupervisor({ env, cwd });
    await expect(supervisor.health({ waitForStart: false })).resolves.toEqual({
      state: 'unavailable',
      protocolVersion: 1,
      error: { code: 'DAEMON_STARTING' },
    });
    await expect(supervisor.health()).resolves.toMatchObject({ state: 'ready' });

    // A stopped daemon is not starting, and a second start is waited for.
    await supervisor.stop();
    await expect(supervisor.health({ waitForStart: false })).resolves.toMatchObject({
      state: 'unavailable',
      error: { code: 'DAEMON_UNAVAILABLE' },
    });
    const restarting = supervisor.start();
    await expect(supervisor.health({ waitForStart: false })).resolves.toMatchObject({ state: 'ready' });
    await expect(restarting).resolves.toMatchObject({ state: 'ready' });
  }, 30_000);

  it('reports a failed first start to a non-waiting health probe instead of DAEMON_STARTING', async () => {
    const root = await makeFixtureRoot();
    const cwd = join(root, 'project');
    const agentDir = join(root, 'agent');
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    const sessionDirectory = getPiSessionDirectory({ cwd, agentDir });
    await mkdir(sessionDirectory, { recursive: true });
    await writeFile(join(sessionDirectory, 'corrupt.jsonl'), '{"type":"session"}\nnot-json\n');
    const env = {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: join(root, 'data'),
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    };

    supervisor = createPiSessionDaemonSupervisor({ env, cwd });
    const starting = supervisor.start();
    await expect(supervisor.health({ waitForStart: false })).resolves.toMatchObject({
      state: 'unavailable',
      error: { code: 'DAEMON_STARTING' },
    });
    await expect(starting).rejects.toMatchObject({ code: 'MALFORMED_SESSION_JSONL' });
    // A failed start is not "starting" any more: the probe waits for the
    // next start attempt and surfaces its failure as before.
    await expect(supervisor.health({ waitForStart: false })).resolves.toMatchObject({
      state: 'unavailable',
      error: { code: 'MALFORMED_SESSION_JSONL' },
    });
  }, 30_000);

  it('starts, reuses, health-checks, and stops a private daemon without exposing its credential', async () => {
    const root = await makeFixtureRoot();
    const cwd = join(root, 'project');
    const agentDir = join(root, 'agent');
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    const env = {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: join(root, 'data'),
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    };

    supervisor = createPiSessionDaemonSupervisor({ env, cwd });
    await expect(supervisor.start()).resolves.toMatchObject({ state: 'ready', reused: false, protocolVersion: 1, streamEpoch: expect.stringMatching(/^[0-9a-f]{32}$/) });
    await expect(supervisor.start()).resolves.toMatchObject({ state: 'ready', reused: true, protocolVersion: 1, streamEpoch: expect.stringMatching(/^[0-9a-f]{32}$/) });
    await expect(supervisor.health()).resolves.toEqual({
      state: 'ready',
      protocolVersion: 1,
      capabilities: expect.arrayContaining(['projects.list', 'projects.select', 'sessions.list', 'sessions.create', 'sessions.open', 'sessions.rename', 'sessions.delete', 'sessions.tree', 'sessions.navigate', 'sessions.fork', 'sessions.clone', 'sessions.prompt', 'sessions.steer', 'sessions.followUp', 'sessions.abort', 'sessions.setModel', 'sessions.setThinking', 'sessions.compact', 'providers.list', 'providers.config.get', 'providers.models.set', 'providers.status', 'providers.login', 'providers.login.respond', 'providers.login.status', 'providers.logout', 'settings.get', 'settings.set', 'resources.list', 'resources.update', 'resources.prompts.create', 'resources.prompts.update', 'resources.prompts.delete', 'events.streamEpoch']),
      streamEpoch: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    await expect(supervisor.request('sessions.list')).resolves.toMatchObject({ sessions: expect.any(Array) });

    const credential = await readFile(supervisor.paths.credentialFile, 'utf8');
    expect(credential.trim()).toHaveLength(64);
    if (process.platform !== 'win32') {
      expect((await stat(supervisor.paths.credentialFile)).mode & 0o777).toBe(0o600);
    }
    expect(JSON.stringify(await supervisor.health())).not.toContain(credential.trim());

    await expect(supervisor.stop()).resolves.toEqual({ state: 'stopped' });
    await expect(supervisor.stop()).resolves.toEqual({ state: 'stopped' });
    await expect(supervisor.health()).resolves.toMatchObject({
      state: 'unavailable',
      error: { code: 'DAEMON_UNAVAILABLE' },
    });
  }, 20_000);

  it('passes a per-request timeout to the IPC client and keeps the default otherwise', async () => {
    const root = await makeFixtureRoot();
    const cwd = join(root, 'project');
    const agentDir = join(root, 'agent');
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    const env = {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: join(root, 'data'),
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    };
    const seen = [];
    supervisor = createPiSessionDaemonSupervisor({
      env,
      cwd,
      request: (options) => {
        if (options.command === 'sessions.list') seen.push(options.timeoutMs);
        return requestSessionDaemon(options);
      },
    });
    await supervisor.start();
    await supervisor.request('sessions.list', undefined, { timeoutMs: 600_000 });
    await supervisor.request('sessions.list');
    expect(seen).toEqual([600_000, undefined]);
  }, 20_000);

  it('replaces a healthy daemon that predates entrypoint identity', async () => {
    const root = await makeFixtureRoot();
    const cwd = join(root, 'project');
    const agentDir = join(root, 'agent');
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    const env = {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: join(root, 'data'),
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    };

    supervisor = createPiSessionDaemonSupervisor({ env, cwd });
    await expect(supervisor.start()).resolves.toMatchObject({ state: 'ready', reused: false });
    const first = JSON.parse(await readFile(supervisor.paths.stateFile, 'utf8'));
    expect(typeof first.entrypoint).toBe('string');
    const firstPid = first.pid;
    const { entrypoint: _entrypoint, ...legacyState } = first;
    await writeFile(supervisor.paths.stateFile, JSON.stringify(legacyState));

    await expect(supervisor.start()).resolves.toMatchObject({ state: 'ready', reused: false });
    await waitForExit(firstPid);
    const second = JSON.parse(await readFile(supervisor.paths.stateFile, 'utf8'));
    expect(second.pid).not.toBe(firstPid);
    expect(second.entrypoint).toBe(first.entrypoint);
  }, 20_000);

  it('spawns the daemon as Node when the parent process is Electron', async () => {
    const root = await makeFixtureRoot();
    const cwd = join(root, 'project');
    const agentDir = join(root, 'agent');
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    const env = {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: join(root, 'data'),
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    };
    let spawnEnv;
    supervisor = createPiSessionDaemonSupervisor({
      env,
      cwd,
      processLike: {
        versions: { electron: '41.2.1' },
        execPath: process.execPath,
        pid: process.pid,
        kill() {
          const error = new Error('ESRCH');
          error.code = 'ESRCH';
          throw error;
        },
      },
      spawn: (_command, _args, options) => {
        spawnEnv = options.env;
        return { pid: 1, unref() {} };
      },
      wait: async () => {},
      startupTimeoutMs: 50,
      daemonReadyTimeoutMs: 50,
      request: async () => {
        const error = new Error('refused');
        error.code = 'DAEMON_CONNECTION_REFUSED';
        throw error;
      },
    });

    await expect(supervisor.start()).rejects.toMatchObject({ code: 'DAEMON_START_TIMEOUT' });
    expect(spawnEnv?.ELECTRON_RUN_AS_NODE).toBe('1');
  });

  it('surfaces asynchronous child spawn errors as DAEMON_SPAWN_FAILED and exits readiness wait early', async () => {
    const root = await makeFixtureRoot();
    const cwd = join(root, 'project');
    const agentDir = join(root, 'agent');
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    const env = {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: join(root, 'data'),
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    };
    const killCalls = [];
    supervisor = createPiSessionDaemonSupervisor({
      env,
      cwd,
      processLike: {
        execPath: process.execPath,
        pid: process.pid,
        kill(...args) {
          killCalls.push(args);
        },
      },
      spawn: () => {
        const child = new EventEmitter();
        child.pid = undefined;
        child.unref = () => {};
        queueMicrotask(() => {
          const error = new Error('spawn EACCES');
          error.code = 'EACCES';
          child.emit('error', error);
        });
        return child;
      },
      wait: async (ms) => {
        await new Promise((resolve) => setTimeout(resolve, ms));
      },
      startupTimeoutMs: 50,
      daemonReadyTimeoutMs: 10_000,
      request: async () => {
        const error = new Error('refused');
        error.code = 'DAEMON_CONNECTION_REFUSED';
        throw error;
      },
    });

    const start = Date.now();
    await expect(supervisor.start()).rejects.toMatchObject({ code: 'DAEMON_SPAWN_FAILED' });
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(1000);
    expect(killCalls.some(([pid]) => pid === undefined)).toBe(false);
  });

  it('surfaces synchronous spawn errors as DAEMON_SPAWN_FAILED', async () => {
    const root = await makeFixtureRoot();
    const cwd = join(root, 'project');
    const agentDir = join(root, 'agent');
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    const env = {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: join(root, 'data'),
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    };
    supervisor = createPiSessionDaemonSupervisor({
      env,
      cwd,
      processLike: {
        execPath: process.execPath,
        pid: process.pid,
        kill() {},
      },
      spawn: () => {
        const error = new Error('spawn ENOENT');
        error.code = 'ENOENT';
        throw error;
      },
      wait: async () => {},
      startupTimeoutMs: 50,
      daemonReadyTimeoutMs: 10_000,
      request: async () => {
        const error = new Error('refused');
        error.code = 'DAEMON_CONNECTION_REFUSED';
        throw error;
      },
    });

    await expect(supervisor.start()).rejects.toMatchObject({ code: 'DAEMON_SPAWN_FAILED' });
  });

  it('uses a per-user Windows named pipe instead of a filesystem socket', () => {
    const windowsSupervisor = createPiSessionDaemonSupervisor({
      env: {
        PICHAMBER_DATA_DIR: join(tmpdir(), 'pichamber-win-data'),
        PICHAMBER_PI_AGENT_DIR: join(tmpdir(), 'pichamber-win-agent'),
      },
      cwd: join(tmpdir(), 'pichamber-win-project'),
      platform: 'win32',
    });
    expect(windowsSupervisor.paths.endpoint).toMatch(/^\\\\\.\\pipe\\pichamber-pi-session-daemon-[0-9a-f]{16}-web$/);
  });

  it('namespaces daemon sidecars per server profile', () => {
    const root = join(tmpdir(), 'pichamber-pi-supervisor-profiles-');
    const installed = createPiSessionDaemonSupervisor({
      env: { PICHAMBER_DATA_DIR: join(root, 'data') },
      cwd: join(root, 'project'),
      port: 3000,
    });
    const dev = createPiSessionDaemonSupervisor({
      env: { PICHAMBER_DATA_DIR: join(root, 'data'), PICHAMBER_SERVER_PROFILE_KIND: 'dev' },
      cwd: join(root, 'project'),
      port: 3000,
    });
    const otherPort = createPiSessionDaemonSupervisor({
      env: { PICHAMBER_DATA_DIR: join(root, 'data') },
      cwd: join(root, 'project'),
      port: 3902,
    });
    expect(installed.paths.profileKey).toBe('web-p3000');
    expect(dev.paths.profileKey).toBe('web-dev-p3000');
    for (const supervisor of [installed, dev, otherPort]) {
      expect(supervisor.paths.credentialFile).toContain(supervisor.paths.profileKey);
      expect(supervisor.paths.stateFile).toContain(supervisor.paths.profileKey);
      expect(supervisor.paths.lockFile).toContain(supervisor.paths.profileKey);
      expect(supervisor.paths.logFile).toContain(supervisor.paths.profileKey);
    }
    const paths = [installed, dev, otherPort].map((item) => item.paths.stateFile);
    expect(new Set(paths).size).toBe(3);
    expect(installed.paths.endpoint).not.toBe(dev.paths.endpoint);
    expect(installed.paths.credentialFile).not.toBe(otherPort.paths.credentialFile);
  });

  it('bounds an unresponsive Windows daemon probe by the supervisor operation timeout', async () => {
    const root = await makeFixtureRoot();
    const dataDir = join(root, 'data');
    const piDataDir = join(dataDir, 'pi', 'daemons', 'web');
    await mkdir(piDataDir, { recursive: true });
    const daemonPid = 7_331;
    const processLike = {
      pid: 4_242,
      execPath: process.execPath,
      versions: { electron: '41.2.1' },
      kill(pid, signal) {
        if (pid === daemonPid && signal === 0) return;
        const error = new Error('ESRCH');
        error.code = 'ESRCH';
        throw error;
      },
    };
    const probeTimeoutMs = 20;
    const windowsSupervisor = createPiSessionDaemonSupervisor({
      env: { PICHAMBER_DATA_DIR: dataDir },
      cwd: root,
      dataDir,
      platform: 'win32',
      processLike,
      startupTimeoutMs: probeTimeoutMs,
      request: () => new Promise(() => {}),
    });
    await writeFile(windowsSupervisor.paths.credentialFile, `${'a'.repeat(64)}\n`);
    await writeFile(windowsSupervisor.paths.stateFile, JSON.stringify({
      protocolVersion: 1,
      pid: daemonPid,
      endpoint: windowsSupervisor.paths.endpoint,
      profileKey: windowsSupervisor.paths.profileKey,
      daemonId: 'daemon-hung',
      serverInstanceId: windowsSupervisor.paths.serverInstanceId,
      startedAt: new Date().toISOString(),
    }));

    const startedAt = Date.now();
    await expect(windowsSupervisor.health()).resolves.toMatchObject({
      state: 'unavailable',
      error: { code: 'DAEMON_UNAVAILABLE' },
    });
    expect(Date.now() - startedAt).toBeLessThan(probeTimeoutMs * 5);
  });

  it('recovers from a leftover empty daemon lock instead of failing as unavailable', async () => {
    const root = await makeFixtureRoot();
    const cwd = join(root, 'project');
    const agentDir = join(root, 'agent');
    const dataDir = join(root, 'data');
    await Promise.all([mkdir(cwd), mkdir(agentDir), mkdir(join(dataDir, 'pi', 'daemons', 'web'), { recursive: true })]);
    const lockFile = join(dataDir, 'pi', 'daemons', 'web', 'operation.lock');
    await writeFile(lockFile, '');
    const past = new Date(Date.now() - 1_000);
    await utimes(lockFile, past, past);
    const env = {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: dataDir,
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    };

    supervisor = createPiSessionDaemonSupervisor({ env, cwd });
    await expect(supervisor.start()).resolves.toMatchObject({ state: 'ready', reused: false });
  }, 20_000);

  it('recovers from a malformed daemon lock instead of failing as unavailable', async () => {
    const root = await makeFixtureRoot();
    const cwd = join(root, 'project');
    const agentDir = join(root, 'agent');
    const dataDir = join(root, 'data');
    await Promise.all([mkdir(cwd), mkdir(agentDir), mkdir(join(dataDir, 'pi', 'daemons', 'web'), { recursive: true })]);
    const lockFile = join(dataDir, 'pi', 'daemons', 'web', 'operation.lock');
    await writeFile(lockFile, '{');
    const past = new Date(Date.now() - 1_000);
    await utimes(lockFile, past, past);
    const env = {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: dataDir,
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    };

    supervisor = createPiSessionDaemonSupervisor({ env, cwd });
    await expect(supervisor.start()).resolves.toMatchObject({ state: 'ready', reused: false });
  }, 20_000);

  // A container numbers pids from 1 on every start, so files left in the
  // data folder by the previous container can name a pid a live, unrelated
  // process now has: here, this test process (#327).
  describe('a recorded pid that now belongs to another process', () => {
    const setup = async () => {
      const root = await makeFixtureRoot();
      const cwd = join(root, 'project');
      const agentDir = join(root, 'agent');
      const dataDir = join(root, 'data');
      const profileDir = join(dataDir, 'pi', 'daemons', 'web');
      await Promise.all([mkdir(cwd), mkdir(agentDir), mkdir(profileDir, { recursive: true })]);
      const env = {
        ...process.env,
        PI_OFFLINE: '1',
        PICHAMBER_DATA_DIR: dataDir,
        PICHAMBER_PI_AGENT_DIR: agentDir,
        XDG_RUNTIME_DIR: join(root, 'runtime'),
      };
      return { env, cwd, profileDir };
    };
    const leftState = (paths, pidStart) => JSON.stringify({
      protocolVersion: 1,
      pid: process.pid,
      ...(pidStart ? { pidStart } : {}),
      endpoint: paths.endpoint,
      profileKey: paths.profileKey,
      daemonId: 'daemon-before-restart',
      serverInstanceId: 'server-before-restart',
      startedAt: new Date().toISOString(),
    });

    it('starts a daemon over a state file whose pid started later than the daemon that wrote it', async () => {
      const { env, cwd } = await setup();
      supervisor = createPiSessionDaemonSupervisor({ env, cwd });
      await writeFile(supervisor.paths.stateFile, leftState(supervisor.paths, '1@boot-before-restart'));
      await expect(supervisor.start()).resolves.toMatchObject({ state: 'ready', reused: false });
      // The new daemon records its own start beside its pid.
      const state = JSON.parse(await readFile(supervisor.paths.stateFile, 'utf8'));
      if (process.platform === 'linux' || process.platform === 'darwin' || process.platform === 'win32') {
        expect(state.pidStart).toMatch(/^(\d+(@[0-9a-f-]+)?|darwin-\d+|win32-\d+)$/);
      }
    }, 20_000);

    it('still refuses while the process that wrote the state file runs', async () => {
      const { env, cwd } = await setup();
      const quiet = createPiSessionDaemonSupervisor({ env, cwd });
      await writeFile(quiet.paths.stateFile, leftState(quiet.paths, '1@boot-a'));
      const sameProcess = createPiSessionDaemonSupervisor({ env, cwd, readStart: async () => ({ id: '1@boot-a', startedAtMs: null }) });
      await expect(sameProcess.start()).rejects.toMatchObject({ code: 'DAEMON_UNAVAILABLE' });
    });

    it('steals an operation lock whose pid started later than the server that claimed it', async () => {
      const { env, cwd, profileDir } = await setup();
      await writeFile(join(profileDir, 'operation.lock'), JSON.stringify({
        pid: process.pid,
        startTime: '1@boot-before-restart',
        nonce: 'server-before-restart',
        claimedAt: new Date().toISOString(),
      }));
      supervisor = createPiSessionDaemonSupervisor({ env, cwd, startupTimeoutMs: 5_000 });
      await expect(supervisor.start()).resolves.toMatchObject({ state: 'ready', reused: false });
    }, 20_000);

    it('serializes concurrent stale operation-lock reclamation across server processes', async () => {
      const { env, cwd, profileDir } = await setup();
      const stalePid = 36;
      const daemonPid = 55_001;
      const procA = { pid: 40_101, execPath: process.execPath, versions: {}, kill: () => true };
      const procB = { pid: 40_102, execPath: process.execPath, versions: {}, kill: () => true };
      await writeFile(join(profileDir, 'operation.lock'), JSON.stringify({
        pid: stalePid,
        startTime: '1@boot-before-restart',
        nonce: 'server-before-restart',
        claimedAt: new Date().toISOString(),
      }));

      let bStartedProbing;
      const bIsProbing = new Promise((resolve) => { bStartedProbing = resolve; });
      let releaseBProbe;
      const bProbeGate = new Promise((resolve) => { releaseBProbe = resolve; });
      let aSpawned;
      const aDidSpawn = new Promise((resolve) => { aSpawned = resolve; });
      let allowDaemonReady;
      const daemonMayBeReady = new Promise((resolve) => { allowDaemonReady = resolve; });

      const readStartFor = (caller) => async (pid) => {
        if (pid === procA.pid) return { id: '40101@boot-after', startedAtMs: null };
        if (pid === procB.pid) return { id: '40102@boot-after', startedAtMs: null };
        if (pid === daemonPid) return { id: '55001@boot-after', startedAtMs: null };
        if (pid === stalePid) {
          if (caller === 'B') {
            bStartedProbing();
            await bProbeGate;
          }
          return { id: '2@boot-after', startedAtMs: null };
        }
        return null;
      };

      let spawnCalls = 0;
      let spawnedDaemonId = null;
      let spawnedServerInstanceId = null;
      let spawnedServerPid = procA.pid;
      let spawnedBuildId = null;
      let daemonReady = false;
      const stateFile = join(profileDir, 'daemon-state.json');

      const spawn = (_command, args) => {
        spawnCalls += 1;
        const flag = (name) => args[args.indexOf(name) + 1];
        spawnedDaemonId = flag('--daemon-id');
        spawnedServerInstanceId = flag('--server-instance-id');
        spawnedServerPid = procA.pid;
        spawnedBuildId = flag('--build-id');
        const endpoint = flag('--endpoint');
        const profileKey = flag('--profile-key');
        const entrypoint = args[0];
        aSpawned();
        void daemonMayBeReady.then(async () => {
          await writeFile(stateFile, JSON.stringify({
            protocolVersion: 1,
            pid: daemonPid,
            pidStart: '55001@boot-after',
            endpoint,
            entrypoint,
            profileKey,
            daemonId: spawnedDaemonId,
            serverInstanceId: spawnedServerInstanceId,
            serverPid: spawnedServerPid,
            runtime: 'node',
            buildId: spawnedBuildId,
            startedAt: new Date().toISOString(),
          }));
          daemonReady = true;
        });
        return { pid: daemonPid, once() {}, unref() {} };
      };

      const request = async ({ command, payload }) => {
        if (!daemonReady) {
          const error = new Error('not ready');
          error.code = 'DAEMON_CONNECT_FAILED';
          throw error;
        }
        if (command === 'runtime.health') {
          return {
            state: 'ready',
            protocolVersion: 1,
            daemonPid,
            profileKey: 'web',
            daemonId: spawnedDaemonId,
            serverInstanceId: spawnedServerInstanceId,
            serverPid: spawnedServerPid,
            buildId: spawnedBuildId,
            capabilities: [],
            streamEpoch: 'epoch-1',
          };
        }
        if (command === 'runtime.claim') {
          const current = JSON.parse(await readFile(stateFile, 'utf8'));
          spawnedServerInstanceId = payload.serverInstanceId;
          spawnedServerPid = payload.serverPid;
          await writeFile(stateFile, JSON.stringify({
            ...current,
            serverInstanceId: spawnedServerInstanceId,
            serverPid: spawnedServerPid,
          }));
          return { claimed: true };
        }
        throw new Error(`Unexpected command ${command}`);
      };

      const supervisorB = createPiSessionDaemonSupervisor({
        env,
        cwd,
        processLike: procB,
        readStart: readStartFor('B'),
        spawn,
        request,
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
        startupTimeoutMs: 2_000,
        daemonReadyTimeoutMs: 2_000,
      });
      const supervisorA = createPiSessionDaemonSupervisor({
        env,
        cwd,
        processLike: procA,
        readStart: readStartFor('A'),
        spawn,
        request,
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
        startupTimeoutMs: 2_000,
        daemonReadyTimeoutMs: 2_000,
      });

      const bStart = supervisorB.start();
      await bIsProbing;

      const aStart = supervisorA.start();
      await aDidSpawn;

      // Release B's stale probe while A still holds operation.lock waiting for readiness.
      releaseBProbe();
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(spawnCalls).toBe(1);
      expect(JSON.parse(await readFile(join(profileDir, 'operation.lock'), 'utf8'))).toMatchObject({ pid: procA.pid });

      allowDaemonReady();
      await expect(aStart).resolves.toMatchObject({ state: 'ready', reused: false });
      await expect(bStart).resolves.toMatchObject({ state: 'ready', reused: true });
      expect(spawnCalls).toBe(1);
      await expect(readFile(join(profileDir, 'operation.lock'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(join(profileDir, 'operation.lock.reclaim'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('keeps per-profile daemons independent across one data directory', async () => {
    const root = await makeFixtureRoot();
    const cwd = join(root, 'project');
    const agentDir = join(root, 'agent');
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    const baseEnv = {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: join(root, 'data'),
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    };

    const installed = createPiSessionDaemonSupervisor({ env: baseEnv, cwd, port: 3000 });
    const dev = createPiSessionDaemonSupervisor({
      env: { ...baseEnv, PICHAMBER_SERVER_PROFILE_KIND: 'dev' },
      cwd,
      port: 3000,
    });
    try {
      await installed.start();
      await dev.start();
      const installedState = JSON.parse(await readFile(installed.paths.stateFile, 'utf8'));
      const devState = JSON.parse(await readFile(dev.paths.stateFile, 'utf8'));
      expect(installedState.pid).not.toBe(devState.pid);
      expect(installedState.profileKey).toBe('web-p3000');
      expect(devState.profileKey).toBe('web-dev-p3000');

      const created = await installed.request('sessions.create', { cwd });
      const sessionDirectory = getPiSessionDirectory({ cwd, agentDir });
      await mkdir(sessionDirectory, { recursive: true });
      await writeFile(join(sessionDirectory, `lease_${created.session.id}.jsonl`), `${JSON.stringify({
        type: 'session',
        version: 3,
        id: created.session.id,
        timestamp: new Date().toISOString(),
        cwd,
      })}\n`);
      await expect(dev.request('sessions.open', { sessionId: created.session.id, directory: cwd }))
        .rejects.toMatchObject({ code: 'SESSION_IN_USE' });
      await expect(dev.request('sessions.delete', { sessionId: created.session.id, directory: cwd }))
        .rejects.toMatchObject({ code: 'SESSION_IN_USE' });

      // Stopping one profile must release only its own leases and leave the
      // other daemon running.
      await installed.stop();
      await expect(dev.health()).resolves.toMatchObject({ state: 'ready' });
      await expect(dev.request('sessions.open', { sessionId: created.session.id, directory: cwd }))
        .resolves.toMatchObject({ session: { id: created.session.id } });
      await dev.stop();
      await expect(dev.health()).resolves.toMatchObject({ state: 'unavailable' });
    } finally {
      await installed.stop().catch(() => {});
      await dev.stop().catch(() => {});
    }
  }, 60_000);

  it('refuses to claim a same-profile daemon while its server owner is alive', async () => {
    const root = await makeFixtureRoot();
    const cwd = join(root, 'project');
    const agentDir = join(root, 'agent');
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    const env = {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: join(root, 'data'),
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    };

    const first = createPiSessionDaemonSupervisor({ env, cwd, port: 3000 });
    const peer = createPiSessionDaemonSupervisor({ env, cwd, port: 3000 });
    try {
      await first.start();
      await expect(peer.start()).rejects.toMatchObject({ code: 'DAEMON_PROFILE_IN_USE' });
      await expect(first.health()).resolves.toMatchObject({ state: 'ready' });
    } finally {
      await first.stop().catch(() => {});
      await peer.stop().catch(() => {});
    }
  }, 30_000);

  it('replaces a same-profile daemon when the PiChamber build changes', async () => {
    const root = await makeFixtureRoot();
    const cwd = join(root, 'project');
    const agentDir = join(root, 'agent');
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    const env = {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: join(root, 'data'),
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    };
    const departedServerProcess = {
      pid: 987_654_321,
      execPath: process.execPath,
      versions: process.versions,
      kill(pid, signal) {
        return process.kill(pid, signal);
      },
    };
    const first = createPiSessionDaemonSupervisor({ env, cwd, port: 3000, version: '1.0.0', processLike: departedServerProcess });
    const upgraded = createPiSessionDaemonSupervisor({ env, cwd, port: 3000, version: '2.0.0' });
    try {
      await first.start();
      const firstState = JSON.parse(await readFile(first.paths.stateFile, 'utf8'));
      await expect(upgraded.start()).resolves.toMatchObject({ state: 'ready', reused: false });
      await waitForExit(firstState.pid);
      const upgradedState = JSON.parse(await readFile(upgraded.paths.stateFile, 'utf8'));
      expect(upgradedState.pid).not.toBe(firstState.pid);
      expect(upgradedState.buildId).toBe('2.0.0');
    } finally {
      await first.stop().catch(() => {});
      await upgraded.stop().catch(() => {});
    }
  }, 60_000);

  it('refuses a stale same-profile server stop after a newer instance claims the daemon', async () => {
    const root = await makeFixtureRoot();
    const cwd = join(root, 'project');
    const agentDir = join(root, 'agent');
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    const env = {
      ...process.env,
      PI_OFFLINE: '1',
      PICHAMBER_DATA_DIR: join(root, 'data'),
      PICHAMBER_PI_AGENT_DIR: agentDir,
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    };

    const departedServerProcess = {
      pid: 987_654_321,
      execPath: process.execPath,
      versions: process.versions,
      kill(pid, signal) {
        return process.kill(pid, signal);
      },
    };
    const first = createPiSessionDaemonSupervisor({ env, cwd, port: 3000, processLike: departedServerProcess });
    const second = createPiSessionDaemonSupervisor({ env, cwd, port: 3000 });
    try {
      await first.start();
      const firstState = JSON.parse(await readFile(first.paths.stateFile, 'utf8'));

      // A restarted server on the same profile claims the live daemon.
      await expect(second.start()).resolves.toMatchObject({ state: 'ready', reused: true });
      const claimedState = JSON.parse(await readFile(second.paths.stateFile, 'utf8'));
      expect(claimedState.pid).toBe(firstState.pid);
      expect(claimedState.serverInstanceId).toBe(second.paths.serverInstanceId);

      // The stale first server must not terminate the claimed daemon.
      await expect(first.stop()).rejects.toMatchObject({ code: 'DAEMON_OWNERSHIP_MISMATCH' });
      await expect(second.health()).resolves.toMatchObject({ state: 'ready' });
      await expect(second.stop()).resolves.toEqual({ state: 'stopped' });
    } finally {
      await first.stop().catch(() => {});
      await second.stop().catch(() => {});
    }
  }, 60_000);
});
