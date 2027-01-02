import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { requestSessionDaemon } from './ipc-client.js';
import { getPiSessionDirectory } from './session-jsonl.js';
import { createPiSessionDaemonSupervisor } from './supervisor.js';

// These start real daemon processes, which take their time on a busy machine.
const PATIENT = { startupTimeoutMs: 20_000, daemonReadyTimeoutMs: 60_000 };
vi.setConfig({ testTimeout: 90_000 });

// Each daemon socket lives at
// <root>/runtime/pichamber/pi-daemons/<profile>/daemon.sock (and the intake at
// open-url.sock, two bytes longer), and Unix socket paths stop at 103 bytes on
// macOS (107 on Linux). The suffix below the temporary directory takes up to
// 70 bytes ('/pi-sv-XXXXXX' plus
// '/runtime/pichamber/pi-daemons/web-dev-p3000/open-url.sock'), so a longer
// TMPDIR, such as macOS's /var/folders path, falls back to /tmp.
const FIXTURE_TMPDIR = process.platform === 'win32' || Buffer.byteLength(tmpdir(), 'utf8') <= 103 - 70 ? tmpdir() : '/tmp';
const EPOCH = expect.stringMatching(/^[0-9a-f]{32}$/);
const STARTING = { state: 'unavailable', protocolVersion: 1, error: { code: 'DAEMON_STARTING' } };

const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const readState = async (supervisor) => JSON.parse(await readFile(supervisor.paths.stateFile, 'utf8'));

/** One data folder. Every supervisor made for it is stopped after the test. */
const createMachine = async () => {
  const root = await mkdtemp(join(FIXTURE_TMPDIR, 'pi-sv-'));
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const [cwd, agentDir, dataDir] = ['project', 'agent', 'data'].map((name) => join(root, name));
  await Promise.all([mkdir(cwd), mkdir(agentDir), mkdir(join(dataDir, 'pi', 'daemons', 'web'), { recursive: true })]);
  const env = { ...process.env, PI_OFFLINE: '1', PICHAMBER_DATA_DIR: dataDir, PICHAMBER_PI_AGENT_DIR: agentDir, XDG_RUNTIME_DIR: join(root, 'runtime') };
  const supervise = ({ env: extraEnv, ...options } = {}) => {
    const supervisor = createPiSessionDaemonSupervisor({ env: { ...env, ...extraEnv }, cwd, ...PATIENT, ...options });
    cleanups.push(() => supervisor.stop().catch(() => {}));
    return supervisor;
  };
  const writeSession = async (name, content) => {
    const directory = getPiSessionDirectory({ cwd, agentDir });
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, name), content);
  };
  return { cwd, dataDir, supervise, writeSession };
};

/** A server that has exited since: its pid names no process. */
const departedServer = { pid: 987_654_321, execPath: process.execPath, versions: process.versions, kill: (pid, signal) => process.kill(pid, signal) };

const waitForExit = (pid) => expect.poll(() => {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return error.code;
  }
}).toBe('ESRCH');

describe('one server and its daemon', () => {
  it('starts, reuses and stops a daemon, keeping its credential private', async () => {
    const timeouts = [];
    const { supervise } = await createMachine();
    const supervisor = supervise({
      request: (options) => {
        if (options.command === 'sessions.list') timeouts.push(options.timeoutMs);
        return requestSessionDaemon(options);
      },
    });
    const ready = { state: 'ready', protocolVersion: 1, streamEpoch: EPOCH };
    expect(await supervisor.start()).toMatchObject({ ...ready, reused: false });
    expect(await supervisor.start()).toMatchObject({ ...ready, reused: true });
    const health = await supervisor.health();
    expect(health).toEqual({ ...ready, capabilities: expect.arrayContaining(['sessions.list', 'events.streamEpoch']) });

    const credential = (await readFile(supervisor.paths.credentialFile, 'utf8')).trim();
    expect(credential).toHaveLength(64);
    if (process.platform !== 'win32') expect((await stat(supervisor.paths.credentialFile)).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(health)).not.toContain(credential);

    expect(await supervisor.request('sessions.list', undefined, { timeoutMs: 600_000 })).toMatchObject({ sessions: [] });
    await supervisor.request('sessions.list');
    expect(timeouts).toEqual([600_000, undefined]);

    expect(await supervisor.stop()).toEqual({ state: 'stopped' });
    expect(await supervisor.stop()).toEqual({ state: 'stopped' });
    expect(await supervisor.health()).toMatchObject({ state: 'unavailable', error: { code: 'DAEMON_UNAVAILABLE' } });
  });

  it('answers a probe that will not wait during the first start only', async () => {
    const { supervise } = await createMachine();
    const probe = { waitForStart: false };
    const first = supervise();
    let started = false;
    const starting = first.start().finally(() => { started = true; });
    expect(await first.health(probe)).toEqual(STARTING);
    expect(started).toBe(false);
    expect(await starting).toMatchObject({ state: 'ready' });
    expect(await first.health(probe)).toMatchObject({ state: 'ready', streamEpoch: EPOCH });
    await first.stop();

    // The credential left behind lets a probe ahead of the next server's own
    // start() begin the start.
    const next = supervise();
    expect(await next.health(probe)).toEqual(STARTING);
    expect(await next.health()).toMatchObject({ state: 'ready' });

    // A stopped daemon is not starting, and a second start is waited for.
    await next.stop();
    expect(await next.health(probe)).toMatchObject({ state: 'unavailable', error: { code: 'DAEMON_UNAVAILABLE' } });
    const restarting = next.start();
    expect(await next.health(probe)).toMatchObject({ state: 'ready' });
    await restarting;
  });

  it('reports a session file it cannot read as the reason the start failed', async () => {
    const { supervise, writeSession } = await createMachine();
    await writeSession('corrupt.jsonl', '{"type":"session"}\nnot-json\n');
    const supervisor = supervise();
    const starting = supervisor.start();
    expect(await supervisor.health({ waitForStart: false })).toEqual(STARTING);
    await expect(starting).rejects.toMatchObject({ code: 'MALFORMED_SESSION_JSONL' });
    // A failed start is not "starting" any more, so both probes try again.
    for (const waitForStart of [false, true]) {
      expect(await supervisor.health({ waitForStart })).toMatchObject({ state: 'unavailable', error: { code: 'MALFORMED_SESSION_JSONL' } });
    }
  });

  it('starts another daemon when a probe finds that it crashed', async () => {
    const { supervise } = await createMachine();
    const supervisor = supervise();
    await supervisor.start();
    const { pid } = await readState(supervisor);
    process.kill(pid, 'SIGKILL');
    await waitForExit(pid);
    expect(await supervisor.health()).toMatchObject({ state: 'ready' });
  });
});

describe('a daemon that cannot be reached', () => {
  const spawnError = (code) => Object.assign(new Error(`spawn ${code}`), { code });
  const refused = async () => { throw Object.assign(new Error('refused'), { code: 'DAEMON_CONNECTION_REFUSED' }); };

  it('was started as Node when the server runs in Electron', async () => {
    const { supervise } = await createMachine();
    let spawnEnv;
    const supervisor = supervise({
      processLike: { ...departedServer, versions: { electron: '41.2.1' }, kill() { throw spawnError('ESRCH'); } },
      spawn: (_command, _args, options) => {
        spawnEnv = options.env;
        return { pid: 1, unref() {} };
      },
      wait: async () => {},
      startupTimeoutMs: 50,
      daemonReadyTimeoutMs: 50,
      request: refused,
    });
    await expect(supervisor.start()).rejects.toMatchObject({ code: 'DAEMON_START_TIMEOUT' });
    expect(spawnEnv.ELECTRON_RUN_AS_NODE).toBe('1');
  });

  it.each([
    ['PICHAMBER_OFFLINE=1', { PICHAMBER_OFFLINE: '1' }, undefined, '1'],
    ['PICHAMBER_OFFLINE=true', { PICHAMBER_OFFLINE: 'true' }, undefined, '1'],
    ['offline option', {}, true, '1'],
    ['PICHAMBER_OFFLINE=0', { PICHAMBER_OFFLINE: '0' }, undefined, undefined],
    ['PICHAMBER_OFFLINE unset', {}, undefined, undefined],
  ])('propagates PI_OFFLINE=%s only when offline mode is enabled (%s)', async (_label, extraEnv, offline, expected) => {
    const { cwd, dataDir } = await createMachine();
    let spawnEnv;
    const baseEnv = { ...process.env, PICHAMBER_DATA_DIR: dataDir, ...extraEnv };
    delete baseEnv.PI_OFFLINE;
    const supervisor = createPiSessionDaemonSupervisor({
      env: baseEnv,
      cwd,
      dataDir,
      offline,
      processLike: { ...departedServer, kill() { throw spawnError('ESRCH'); } },
      spawn: (_command, _args, options) => {
        spawnEnv = options.env;
        return { pid: 1, unref() {} };
      },
      wait: async () => {},
      startupTimeoutMs: 50,
      daemonReadyTimeoutMs: 50,
      request: refused,
    });
    await expect(supervisor.start()).rejects.toMatchObject({ code: 'DAEMON_START_TIMEOUT' });
    expect(spawnEnv.PI_OFFLINE).toBe(expected);
  });

  it('replaces a leftover idle daemon when PI_OFFLINE changes, but waits when it is busy', async () => {
    const { cwd, dataDir } = await createMachine();
    const baseEnv = { ...process.env, PICHAMBER_DATA_DIR: dataDir };
    delete baseEnv.PI_OFFLINE;
    delete baseEnv.PICHAMBER_OFFLINE;

    // Idle case: an offline server taking over an idle leftover online daemon replaces it immediately.
    const onlineDeparted = createPiSessionDaemonSupervisor({ env: baseEnv, cwd, dataDir, processLike: departedServer, ...PATIENT });
    cleanups.push(() => onlineDeparted.stop().catch(() => {}));
    await onlineDeparted.start();
    const idleOld = await readState(onlineDeparted);
    expect(idleOld.piOffline).toBe(false);

    const offlineTakeover = createPiSessionDaemonSupervisor({
      env: { ...baseEnv, PICHAMBER_OFFLINE: '1' },
      cwd,
      dataDir,
      ...PATIENT,
    });
    cleanups.push(() => offlineTakeover.stop().catch(() => {}));
    expect(await offlineTakeover.start()).toMatchObject({ state: 'ready', reused: false });
    await waitForExit(idleOld.pid);
    const freshOffline = await readState(offlineTakeover);
    expect(freshOffline.piOffline).toBe(true);
    expect(freshOffline.pid).not.toBe(idleOld.pid);
    await offlineTakeover.stop();

    // Busy case: simulate a working session on the leftover online daemon and verify
    // the offline server keeps serving it without cutting it off until busySessions drops to 0.
    const busyOnline = createPiSessionDaemonSupervisor({ env: baseEnv, cwd, dataDir, processLike: departedServer, ...PATIENT });
    cleanups.push(() => busyOnline.stop().catch(() => {}));
    await busyOnline.start();
    const busyOld = await readState(busyOnline);
    let simulatedBusy = 1;
    const healthPayloads = [];
    const offlineDeferred = createPiSessionDaemonSupervisor({
      env: { ...baseEnv, PICHAMBER_OFFLINE: '1' },
      cwd,
      dataDir,
      idleReplacePollMs: 50,
      request: async (options) => {
        const result = await requestSessionDaemon(options);
        if (options.command === 'runtime.health') {
          healthPayloads.push({ pid: result.daemonPid, includeBusySessions: Boolean(options.payload?.includeBusySessions) });
          if (result.daemonPid === busyOld.pid) {
            return { ...result, busySessions: simulatedBusy };
          }
        }
        return result;
      },
      ...PATIENT,
    });
    cleanups.push(() => offlineDeferred.stop().catch(() => {}));

    // Must reuse while busy rather than cutting off the working turn, asking the
    // mismatched daemon for busySessions (including extension background work).
    expect(await offlineDeferred.start()).toMatchObject({ state: 'ready', reused: true });
    expect((await readState(offlineDeferred)).pid).toBe(busyOld.pid);
    expect(healthPayloads.filter((entry) => entry.pid === busyOld.pid).every((entry) => entry.includeBusySessions)).toBe(true);

    // Once the session becomes idle, the background poll replaces it with a PI_OFFLINE=1 daemon.
    simulatedBusy = 0;
    await expect.poll(async () => {
      try {
        const state = await readState(offlineDeferred);
        return state.pid !== busyOld.pid && state.piOffline === true;
      } catch {
        return false;
      }
    }, { timeout: 30_000, interval: 100 }).toBe(true);
    await waitForExit(busyOld.pid);
    // Routine probes against the matching offline daemon do not request busySessions.
    const freshPid = (await readState(offlineDeferred)).pid;
    expect(await offlineDeferred.health()).toMatchObject({ state: 'ready' });
    expect(healthPayloads.filter((entry) => entry.pid === freshPid).every((entry) => !entry.includeBusySessions)).toBe(true);
    await offlineDeferred.stop();
  });

  it.each([
    ['at once', () => { throw spawnError('ENOENT'); }],
    ['a moment later', () => {
      const child = Object.assign(new EventEmitter(), { pid: undefined, unref() {} });
      queueMicrotask(() => child.emit('error', spawnError('EACCES')));
      return child;
    }],
  ])('fails the start early when the spawn fails %s', async (_name, spawn) => {
    const { supervise } = await createMachine();
    const killed = [];
    const processLike = { execPath: process.execPath, pid: process.pid, kill: (pid) => killed.push(pid) };
    const startedAt = Date.now();
    await expect(supervise({ processLike, spawn, startupTimeoutMs: 50, daemonReadyTimeoutMs: 10_000, request: refused }).start())
      .rejects.toMatchObject({ code: 'DAEMON_SPAWN_FAILED' });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(killed).not.toContain(undefined);
  });

  it('bounds the probe of a Windows daemon that never answers', async () => {
    const { supervise } = await createMachine();
    const daemonPid = 7_331;
    const supervisor = supervise({
      platform: 'win32',
      processLike: { ...departedServer, kill(pid) { if (pid !== daemonPid) throw spawnError('ESRCH'); } },
      startupTimeoutMs: 20,
      request: () => new Promise(() => {}),
    });
    const { endpoint, profileKey, serverInstanceId, credentialFile, stateFile } = supervisor.paths;
    await writeFile(credentialFile, `${'a'.repeat(64)}\n`);
    await writeFile(stateFile, JSON.stringify({ protocolVersion: 1, pid: daemonPid, endpoint, profileKey, daemonId: 'daemon-hung', serverInstanceId, startedAt: new Date().toISOString() }));
    const startedAt = Date.now();
    expect(await supervisor.health()).toMatchObject({ state: 'unavailable', error: { code: 'DAEMON_UNAVAILABLE' } });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });
});

describe('what an earlier server left behind', () => {
  // A container numbers pids from 1 on every start, so files left in the data
  // folder can name a pid a live, unrelated process now has: here, this test
  // process (#327).
  const leftState = ({ endpoint, profileKey }, pidStart) => JSON.stringify({
    protocolVersion: 1, pid: process.pid, pidStart, endpoint, profileKey,
    daemonId: 'daemon-before-restart', serverInstanceId: 'server-before-restart', startedAt: new Date().toISOString(),
  });
  const leftLock = { pid: process.pid, startTime: '1@boot-before-restart', nonce: 'server-before-restart', claimedAt: new Date().toISOString() };

  it.each([
    ['an empty lock', 'lockFile', () => ''],
    ['a malformed lock', 'lockFile', () => '{'],
    ['a lock whose pid is another process now', 'lockFile', () => JSON.stringify(leftLock)],
    ['a state file whose pid is another process now', 'stateFile', (paths) => leftState(paths, '1@boot-before-restart')],
  ])('does not stop a start: %s', async (_name, file, content) => {
    const { supervise } = await createMachine();
    const supervisor = supervise();
    await writeFile(supervisor.paths[file], content(supervisor.paths));
    const past = new Date(Date.now() - 1_000);
    await utimes(supervisor.paths[file], past, past);
    expect(await supervisor.start()).toMatchObject({ state: 'ready', reused: false });
    // The new daemon records its own start beside its pid.
    if (process.platform === 'linux' || process.platform === 'darwin' || process.platform === 'win32') {
      expect((await readState(supervisor)).pidStart).toMatch(/^(\d+(@[0-9a-f-]+)?|darwin-\d+|win32-\d+)$/);
    }
  });

  it('stops a start while the process that wrote the state file runs', async () => {
    const { supervise } = await createMachine();
    const supervisor = supervise({ readStart: async () => ({ id: '1@boot-a', startedAtMs: null }) });
    await writeFile(supervisor.paths.stateFile, leftState(supervisor.paths, '1@boot-a'));
    await expect(supervisor.start()).rejects.toMatchObject({ code: 'DAEMON_UNAVAILABLE' });
  });

  it.each([
    ['is another build', '2.0.0', (state) => state],
    ['predates recording its entrypoint', '1.0.0', ({ entrypoint: _entrypoint, ...state }) => state],
  ])('is replaced when the daemon %s', async (_name, version, rewrite) => {
    const { supervise } = await createMachine();
    const earlier = supervise({ version: '1.0.0', processLike: departedServer });
    await earlier.start();
    const old = await readState(earlier);
    await writeFile(earlier.paths.stateFile, JSON.stringify(rewrite(old)));
    const next = supervise({ version });
    expect(await next.start()).toMatchObject({ state: 'ready', reused: false });
    await waitForExit(old.pid);
    const current = await readState(next);
    expect(current).toMatchObject({ buildId: version, entrypoint: old.entrypoint });
    expect(current.pid).not.toBe(old.pid);
  });

  it('is taken over when the daemon still fits, and the earlier server can no longer stop it', async () => {
    const { supervise } = await createMachine();
    const earlier = supervise({ processLike: departedServer });
    const next = supervise();
    await earlier.start();
    const { pid } = await readState(earlier);
    expect(await next.start()).toMatchObject({ state: 'ready', reused: true });
    expect(await readState(next)).toMatchObject({ pid, serverInstanceId: next.paths.serverInstanceId });
    await expect(earlier.stop()).rejects.toMatchObject({ code: 'DAEMON_OWNERSHIP_MISMATCH' });
    expect(await next.health()).toMatchObject({ state: 'ready' });
    expect(await next.stop()).toEqual({ state: 'stopped' });
  });

  it('is left alone while its server runs', async () => {
    const { supervise } = await createMachine();
    const [first, peer] = [supervise({ port: 3000 }), supervise({ port: 3000 })];
    await first.start();
    await expect(peer.start()).rejects.toMatchObject({ code: 'DAEMON_PROFILE_IN_USE' });
    expect(await first.health()).toMatchObject({ state: 'ready' });
  });
});

describe('server profiles', () => {
  it('have their own files and endpoint', async () => {
    const { dataDir, supervise } = await createMachine();
    const all = [
      supervise({ port: 3000 }),
      supervise({ port: 3000, env: { PICHAMBER_SERVER_PROFILE_KIND: 'dev' } }),
      supervise({ port: 3902 }),
    ].map(({ paths }) => paths);
    expect(all.map(({ profileKey }) => profileKey)).toEqual(['web-p3000', 'web-dev-p3000', 'web-p3902']);
    for (const name of ['credentialFile', 'stateFile', 'lockFile', 'logFile']) {
      for (const paths of all) expect(paths[name]).toContain(paths.profileKey);
    }
    expect(new Set(all.map(({ endpoint }) => endpoint)).size).toBe(3);
    // Sockets go in the user's runtime folder when the system has one.
    const socketFor = (XDG_RUNTIME_DIR) => supervise({ platform: 'linux', env: { XDG_RUNTIME_DIR } }).paths.endpoint;
    expect(socketFor('/run/user/7')).toBe('/run/user/7/pichamber/pi-daemons/web/daemon.sock');
    expect(socketFor(' ')).toBe(join(dataDir, 'runtime', 'pi-daemons', 'web', 'daemon.sock'));
    // Windows has no socket files, so the pipe is named per user.
    expect(supervise({ platform: 'win32' }).paths.endpoint).toMatch(/^\\\\\.\\pipe\\pichamber-pi-session-daemon-[0-9a-f]{16}-web$/);
  });

  it('fails fast when a POSIX daemon.sock or open-url.sock path exceeds the OS Unix socket limit', async () => {
    const { supervise } = await createMachine();
    const openUrlSuffix = '/pichamber/pi-daemons/web/open-url.sock';
    const xdgOfBytes = (targetOpenUrlBytes) => `/${'r'.repeat(targetOpenUrlBytes - openUrlSuffix.length - 1)}`;

    // Exact OS limits succeed for both sockets.
    for (const [platform, limit] of [['linux', 107], ['darwin', 103]]) {
      const { paths } = supervise({ platform, env: { XDG_RUNTIME_DIR: xdgOfBytes(limit) } });
      expect(Buffer.byteLength(paths.openUrlSocket)).toBe(limit);
    }

    // One byte past the limit fails fast even when daemon.sock (2 bytes shorter) still fits.
    // When XDG_RUNTIME_DIR is set, advise shortening or unsetting it rather than only PICHAMBER_DATA_DIR.
    for (const [platform, limit] of [['linux', 107], ['darwin', 103]]) {
      expect(() => supervise({ platform, env: { XDG_RUNTIME_DIR: xdgOfBytes(limit + 1) } }))
        .toThrow(expect.objectContaining({
          code: 'DAEMON_ENDPOINT_TOO_LONG',
          message: expect.stringMatching(/Set a shorter XDG_RUNTIME_DIR \(or unset it if PICHAMBER_DATA_DIR fits\)\.$/),
        }));
    }

    // Without XDG_RUNTIME_DIR, a long dataDir advises setting a shorter PICHAMBER_DATA_DIR or XDG_RUNTIME_DIR.
    expect(() => supervise({
      platform: 'linux',
      dataDir: `/${'d'.repeat(80)}`,
      env: { XDG_RUNTIME_DIR: '' },
    })).toThrow(expect.objectContaining({
      code: 'DAEMON_ENDPOINT_TOO_LONG',
      message: expect.stringMatching(/Set a shorter PICHAMBER_DATA_DIR or XDG_RUNTIME_DIR\.$/),
    }));

    // Explicit endpoint override past the limit advises shortening or unsetting that override.
    expect(() => supervise({
      platform: 'linux',
      env: { XDG_RUNTIME_DIR: '/run/u', PICHAMBER_PI_SESSION_DAEMON_ENDPOINT: `/${'e'.repeat(102)}.sock` },
    })).toThrow(expect.objectContaining({
      code: 'DAEMON_ENDPOINT_TOO_LONG',
      message: expect.stringMatching(/Shorten or unset PICHAMBER_PI_SESSION_DAEMON_ENDPOINT\.$/),
    }));

    // When both the override and XDG_RUNTIME_DIR exceed the limit, advise fixing both.
    expect(() => supervise({
      platform: 'linux',
      env: { XDG_RUNTIME_DIR: xdgOfBytes(108), PICHAMBER_PI_SESSION_DAEMON_ENDPOINT: `/${'e'.repeat(102)}.sock` },
    })).toThrow(expect.objectContaining({
      code: 'DAEMON_ENDPOINT_TOO_LONG',
      message: expect.stringMatching(/Shorten or unset PICHAMBER_PI_SESSION_DAEMON_ENDPOINT and set a shorter XDG_RUNTIME_DIR \(or unset it if PICHAMBER_DATA_DIR fits\)\.$/),
    }));

    // When both the override and dataDir (no XDG_RUNTIME_DIR) exceed the limit, advise fixing both.
    expect(() => supervise({
      platform: 'linux',
      dataDir: `/${'d'.repeat(80)}`,
      env: { XDG_RUNTIME_DIR: '', PICHAMBER_PI_SESSION_DAEMON_ENDPOINT: `/${'e'.repeat(102)}.sock` },
    })).toThrow(expect.objectContaining({
      code: 'DAEMON_ENDPOINT_TOO_LONG',
      message: expect.stringMatching(/Shorten or unset PICHAMBER_PI_SESSION_DAEMON_ENDPOINT and set a shorter PICHAMBER_DATA_DIR or XDG_RUNTIME_DIR\.$/),
    }));

    // Multi-byte UTF-8 paths are measured in bytes, not UTF-16 code units.
    const utf8Xdg = `/${'é'.repeat(Math.ceil((108 - openUrlSuffix.length - 1) / 2))}`;
    expect(utf8Xdg.length + openUrlSuffix.length).toBeLessThanOrEqual(107);
    expect(Buffer.byteLength(utf8Xdg + openUrlSuffix)).toBeGreaterThan(107);
    expect(() => supervise({ platform: 'linux', env: { XDG_RUNTIME_DIR: utf8Xdg } }))
      .toThrow(expect.objectContaining({ code: 'DAEMON_ENDPOINT_TOO_LONG' }));
  });

  it('run side by side, and only the one that holds a session can use it', async () => {
    const { cwd, supervise, writeSession } = await createMachine();
    const installed = supervise({ port: 3000 });
    const dev = supervise({ port: 3000, env: { PICHAMBER_SERVER_PROFILE_KIND: 'dev' } });
    await Promise.all([installed.start(), dev.start()]);
    expect((await readState(installed)).pid).not.toBe((await readState(dev)).pid);

    const { session: { id } } = await installed.request('sessions.create', { cwd });
    await writeSession(`lease_${id}.jsonl`, `${JSON.stringify({ type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd })}\n`);
    for (const command of ['sessions.open', 'sessions.delete']) {
      await expect(dev.request(command, { sessionId: id, directory: cwd })).rejects.toMatchObject({ code: 'SESSION_IN_USE' });
    }
    await installed.stop();
    expect(await dev.health()).toMatchObject({ state: 'ready' });
    expect(await dev.request('sessions.open', { sessionId: id, directory: cwd })).toMatchObject({ session: { id } });
  });
});
