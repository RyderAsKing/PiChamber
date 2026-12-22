import { spawn as spawnChildProcess } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createPiSessionDaemonSupervisor } from './supervisor.js';

// Stopping a daemon means signalling a process. A sandboxed daemon can write
// its own state file, so for one the server goes only by the record it keeps
// of the launcher it started itself.

const [SERVER, LAUNCHER, DAEMON, VICTIM] = [1000, 4242, 4243, 777];
const folders = [];
afterEach(() => Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true }))));

const createFolder = async (prefix) => {
  const folder = await mkdtemp(prefix);
  folders.push(folder);
  return folder;
};

const failure = (code) => Object.assign(new Error(code), { code });
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
const exists = (file) => access(file).then(() => true, () => false);

/** The options every supervisor here is made with. */
const hostOptions = async () => {
  const root = await createFolder(join(tmpdir(), 'pichamber-launcher-stop-'));
  const dataDir = join(root, 'data');
  const env = { PATH: process.env.PATH, PICHAMBER_DATA_DIR: dataDir, XDG_RUNTIME_DIR: await createFolder('/tmp/pls-') };
  return { env, dataDir, port: 3000, cwd: root, platform: 'linux' };
};

/**
 * A made-up host: its running processes, and a daemon whose health answer
 * repeats its state file, as one under an attacker's control would.
 */
const createHost = async ({ sandboxed = true } = {}) => {
  const options = await hostOptions();
  const running = new Map([[1, 'init'], [SERVER, 'server'], [VICTIM, 'victim']]);
  const signals = [];
  const commands = [];
  let stateFile;

  const spawn = (_command, args) => {
    const given = (flag) => args[args.indexOf(flag) + 1];
    stateFile = given('--state-file');
    running.set(LAUNCHER, 'launcher').set(DAEMON, 'daemon');
    const state = {
      protocolVersion: 1,
      pid: sandboxed ? DAEMON : LAUNCHER,
      endpoint: given('--endpoint'),
      profileKey: given('--profile-key'),
      serverInstanceId: given('--server-instance-id'),
      serverPid: Number(given('--server-pid')),
      daemonId: given('--daemon-id'),
      buildId: given('--build-id'),
      entrypoint: args.find((arg) => arg.endsWith('daemon-process.js')),
      startedAt: new Date().toISOString(),
    };
    void mkdir(dirname(stateFile), { recursive: true }).then(() => writeFile(stateFile, JSON.stringify(state)));
    return { pid: LAUNCHER, unref() {}, once() {} };
  };
  const supervisor = createPiSessionDaemonSupervisor({
    ...options,
    spawn,
    processLike: {
      pid: SERVER,
      execPath: '/opt/node/bin/node',
      versions: { node: '24.0.0' },
      kill(pid, signal) {
        if (signal !== 0) signals.push([pid, signal]);
        if (!running.has(pid)) throw failure('ESRCH');
        // The launcher passes it on to the daemon and ends after it.
        if (signal === 'SIGTERM' && [LAUNCHER, DAEMON].includes(pid)) [LAUNCHER, DAEMON].forEach((own) => running.delete(own));
        return true;
      },
    },
    request: async ({ command }) => {
      commands.push(command);
      if (!running.has(DAEMON) || !running.has(LAUNCHER)) throw failure('DAEMON_CONNECTION_REFUSED');
      // A shutdown is acknowledged, but the daemon goes on running.
      if (command !== 'runtime.health') return {};
      const { pid, ...state } = await readJson(stateFile);
      return { ...state, state: 'ready', daemonPid: pid, capabilities: [] };
    },
    readProcessIdentity: async (pid) => running.get(pid) ?? null,
    wait: async () => {},
    startupTimeoutMs: 200,
    daemonReadyTimeoutMs: 2_000,
    ...(sandboxed ? { launch: async ({ command, args, env }) => ({ command: '/usr/bin/launcher', args: [command, ...args], env }) } : {}),
  });
  const change = async (file, fields) => writeFile(file, JSON.stringify({ ...await readJson(file), ...fields }));
  return { supervisor, paths: supervisor.paths, dataDir: options.dataDir, running, signals, commands, change };
};

describe('a sandboxed daemon', () => {
  it('is asked to shut down, then its launcher is signalled, by a record the sandbox cannot write', async () => {
    const { supervisor, paths, dataDir, running, signals, commands } = await createHost();
    const own = join(dataDir, 'pi', 'launchers', paths.profileKey);
    expect([paths.lockFile, paths.launcherFile]).toEqual([join(own, 'operation.lock'), join(own, 'launcher.json')]);
    expect(own.startsWith(paths.profileDir)).toBe(false);

    expect(await supervisor.start()).toMatchObject({ state: 'ready', reused: false });
    expect(await readJson(paths.launcherFile)).toMatchObject({
      pid: LAUNCHER, identity: 'launcher', profileKey: paths.profileKey, serverInstanceId: paths.serverInstanceId,
    });
    expect(await supervisor.stop()).toEqual({ state: 'stopped' });
    expect(commands).toContain('runtime.shutdown');
    expect(signals).toEqual([[LAUNCHER, 'SIGTERM']]);
    expect(running.has(LAUNCHER)).toBe(false);
    expect([await exists(paths.launcherFile), await exists(paths.stateFile)]).toEqual([false, false]);
  });

  const STOPPED = { state: 'stopped' };
  it.each([
    ['its state file names another process', ({ change, paths }) => change(paths.stateFile, { pid: VICTIM }), STOPPED, [LAUNCHER]],
    ['its credential and state file are gone', ({ paths }) => Promise.all([rm(paths.credentialFile), rm(paths.stateFile)]), STOPPED, [LAUNCHER]],
    ['the launcher ended and its pid is another process now', ({ running }) => {
      running.set(LAUNCHER, 'someone else');
      running.delete(DAEMON);
    }, STOPPED, []],
    ['there is no record of the launcher', async ({ change, paths }) => {
      await rm(paths.launcherFile);
      await change(paths.stateFile, { pid: VICTIM });
    }, { code: 'DAEMON_STOP_TIMEOUT' }, []],
    ['the record is another server\'s', ({ change, paths }) => change(paths.launcherFile, { serverInstanceId: 'newer' }), { code: 'DAEMON_OWNERSHIP_MISMATCH' }, []],
  ])('never costs another process its life when %s', async (_name, tamper, outcome, signalled) => {
    const host = await createHost();
    await host.supervisor.start();
    await tamper(host);
    expect(await host.supervisor.stop().catch((error) => error)).toMatchObject(outcome);
    expect(host.signals).toEqual(signalled.map((pid) => [pid, 'SIGTERM']));
  });

  it('cannot hold up the server with a lock of its own', async () => {
    const { supervisor, paths } = await createHost();
    await mkdir(paths.profileDir, { recursive: true });
    // Process 1 always runs, so this lock would never be taken over.
    await writeFile(join(paths.profileDir, 'operation.lock'), JSON.stringify({ pid: 1 }));
    expect(await supervisor.start()).toMatchObject({ state: 'ready' });
    expect(await supervisor.stop()).toEqual(STOPPED);
  });

  it('is not started twice while its launcher still runs', async () => {
    const { supervisor, paths, running, signals } = await createHost();
    await supervisor.start();
    running.delete(DAEMON);
    await rm(paths.stateFile);
    await expect(supervisor.start()).rejects.toMatchObject({ code: 'DAEMON_UNAVAILABLE' });
    expect(signals).toEqual([]);
  });

  it.runIf(process.platform === 'linux')('has its launcher recorded by the time /proc says it started', async () => {
    let child;
    let startTime;
    const supervisor = createPiSessionDaemonSupervisor({
      ...await hostOptions(),
      // A launcher that never answers, so that the start gives up on it.
      spawn: (_command, _args, options) => {
        child = spawnChildProcess('sleep', ['30'], { ...options, stdio: 'ignore' });
        startTime = readFile(`/proc/${child.pid}/stat`, 'utf8').then((stat) => stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
        return child;
      },
      request: async () => { throw failure('DAEMON_CONNECTION_REFUSED'); },
      wait: (ms) => new Promise((done) => setTimeout(done, ms)),
      startupTimeoutMs: 500,
      daemonReadyTimeoutMs: 300,
      launch: async (launch) => launch,
    });
    try {
      await expect(supervisor.start()).rejects.toMatchObject({ code: 'DAEMON_START_TIMEOUT' });
      expect(await readJson(supervisor.paths.launcherFile)).toMatchObject({ pid: child.pid, identity: `linux-start:${await startTime}` });
    } finally {
      child.kill('SIGKILL');
    }
  });
});

it('the main daemon is signalled by its state file, and has no launcher record', async () => {
  const { supervisor, paths, dataDir, signals, commands } = await createHost({ sandboxed: false });
  expect([paths.lockFile, paths.launcherFile]).toEqual([join(paths.profileDir, 'operation.lock'), undefined]);
  await supervisor.start();
  expect(await supervisor.stop()).toEqual({ state: 'stopped' });
  expect(commands).toContain('runtime.shutdown');
  expect(signals).toEqual([[LAUNCHER, 'SIGTERM']]);
  expect(await exists(join(dataDir, 'pi', 'launchers'))).toBe(false);
});
