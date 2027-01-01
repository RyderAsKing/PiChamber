import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createNonoLauncher, NONO_PROFILE_FILE } from '../sandbox/nono-launcher.js';
import { prepareProjectSandbox } from '../sandbox/project-sandbox.js';
import { getPiSessionDirectory } from './session-jsonl.js';
import { createPiSessionDaemonSupervisor, createSandboxedPiSessionDaemonSupervisor } from './supervisor.js';

// How a project's daemon is started inside nono: what it may reach, and what
// it is told. Nothing is started here; supervisor-sandbox-nono.e2e.test.js
// checks the same from inside a real sandbox.

const DAEMON_ENTRYPOINT = fileURLToPath(new URL('./daemon-process.js', import.meta.url));
const PROJECT_ID = 'a'.repeat(40);
const SOCKET_NAME = '/runtime/pi-daemons/sbx-0123456789abcdef/daemon.sock';

let root;
let runtimeDir;
let dataDir;
let agentDir;
let project;
let worktree;
let shared;
let env;
let nono;
let spawns;
let tmpParent;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pichamber-sandbox-supervisor-'));
  // Short on purpose: the daemon socket path must fit a Unix socket address.
  runtimeDir = await mkdtemp('/tmp/pcx-');
  tmpParent = await realpath(await mkdtemp('/tmp/pct-'));
  dataDir = join(root, 'data');
  agentDir = join(root, 'home', '.pi', 'agent');
  project = join(root, 'code', 'projA');
  worktree = join(dataDir, 'worktree', PROJECT_ID, 'feature');
  shared = join(root, 'shared-docs');
  await Promise.all([join(agentDir, 'extensions'), project, worktree, shared, join(root, 'scratch')]
    .map((folder) => mkdir(folder, { recursive: true })));
  await writeFile(join(agentDir, 'settings.json'), '{}');
  await writeFile(join(agentDir, 'auth.json'), '{}');
  env = { PATH: process.env.PATH, PICHAMBER_DATA_DIR: dataDir, PICHAMBER_PI_AGENT_DIR: agentDir, XDG_RUNTIME_DIR: runtimeDir };
  nono = await writeNono('echo "  * Landlock V6"');
  spawns = [];
});
afterEach(() => Promise.all([root, runtimeDir, tmpParent].map((folder) => rm(folder, { recursive: true, force: true }))));

const writeNono = async (setup) => {
  const file = join(root, 'nono');
  await writeFile(file, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "nono 0.82.0"; exit 0; fi\n${setup}\n`);
  await chmod(file, 0o755);
  return file;
};

const prepare = (options = {}) => prepareProjectSandbox({
  dataDir,
  agentDir,
  projectRoot: project,
  projectId: PROJECT_ID,
  worktreeDirs: [worktree],
  serverPort: 3000,
  readRoots: ['/opt/node', '/opt/pichamber'],
  tmpParent,
  extraFolders: [{ path: shared, access: 'read' }, { path: join(root, 'scratch'), access: 'readWrite' }],
  allowHosts: ['api.anthropic.com'],
  allowLocalPorts: [8080],
  ...options,
});

/** A host on which nothing runs, so that a start gets as far as its command. */
const quietHost = () => ({
  env,
  port: 3000,
  processLike: {
    execPath: '/opt/node/bin/node',
    pid: process.pid,
    versions: { node: '24.0.0' },
    kill() { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); },
  },
  spawn: (command, args, options) => {
    spawns.push({ command, args, options });
    return { pid: 1, unref() {} };
  },
  request: async () => { throw Object.assign(new Error('refused'), { code: 'DAEMON_CONNECTION_REFUSED' }); },
  wait: async () => {},
  startupTimeoutMs: 50,
  daemonReadyTimeoutMs: 50,
});

const createSupervisor = async ({ sandbox, ...options } = {}) => createSandboxedPiSessionDaemonSupervisor({
  ...quietHost(),
  launcher: createNonoLauncher({ command: nono, platform: 'linux', readProcVersion: async () => '' }),
  sandbox: sandbox ?? await prepare(),
  ...options,
});

/** Start, and give the command that was run. */
const launch = async (supervisor) => {
  await expect(supervisor.start()).rejects.toMatchObject({ code: 'DAEMON_START_TIMEOUT' });
  expect(spawns).toHaveLength(1);
  return spawns[0];
};

describe('the command of a sandboxed daemon', () => {
  it('is the daemon\'s own, inside nono, with this project\'s folders and network', async () => {
    const sandbox = await prepare();
    const supervisor = await createSupervisor({ sandbox });
    const { command, args, options } = await launch(supervisor);
    const { paths } = supervisor;
    const own = (name) => join(dataDir, 'pi', 'sandbox', sandbox.projectKey, name);
    const sorted = (flag, folders) => folders.sort().flatMap((folder) => [flag, folder]);

    expect(paths.profileKey).toMatch(new RegExp(`^web-p3000-sbx-${sandbox.projectKey}-[0-9a-f]{12}$`));
    expect(paths.profileDir).toBe(join(dataDir, 'pi', 'daemons', paths.profileKey));
    // Named by a hash of the long sandbox key, so the socket path stays short.
    expect(paths.runtimeDir).toMatch(new RegExp(`^${runtimeDir}/pichamber/pi-daemons/sbx-[0-9a-f]{16}$`));
    expect(command).toBe(nono);
    expect(args).toEqual([
      'run', '-s', '--profile', NONO_PROFILE_FILE, '--no-rollback', '--no-audit', '--no-diagnostics',
      // The links to the session folders are readable only.
      ...sorted('--read', ['/opt/node', '/opt/pichamber', join(agentDir, 'extensions'), own('sessions'), shared]),
      // The credential is in the server's own folder: readable, not replaceable.
      '--read-file', join(dataDir, 'pi', 'launchers', paths.profileKey, 'session-daemon.key'),
      '--read-file', join(agentDir, 'auth.json'),
      '--read-file', join(agentDir, 'settings.json'),
      ...sorted('--allow', [
        project,
        join(agentDir, '.pichamber', 'locks', 'sandbox-sessions', sandbox.projectKey),
        getPiSessionDirectory({ cwd: project, agentDir }),
        getPiSessionDirectory({ cwd: worktree, agentDir }),
        join(dataDir, 'pi', 'daemons', paths.profileKey),
        own('agent'),
        sandbox.tmpDir,
        own('cache'),
        join(dataDir, 'worktree', PROJECT_ID),
        join(root, 'scratch'),
      ]),
      '--allow-unix-socket-dir-bind', paths.runtimeDir,
      '--allow-domain', 'api.anthropic.com',
      '--allow-connect-port', '8080',
      '--',
      '/opt/node/bin/node', DAEMON_ENTRYPOINT,
      '--endpoint', join(paths.runtimeDir, 'daemon.sock'),
      '--credential-file', paths.credentialFile,
      '--state-file', paths.stateFile,
      '--cwd', project,
      '--profile-key', paths.profileKey,
      '--server-instance-id', paths.serverInstanceId,
      '--server-pid', String(process.pid),
      '--daemon-id', expect.stringMatching(/^[0-9a-f-]{36}$/),
      '--runtime', 'web',
      '--build-id', 'unknown',
      '--agent-dir', own('agent'),
      // Leases key on the real agent folder, so this daemon and the main one
      // exclude each other, but are kept in the only lease folder it may use.
      '--lease-agent-dir', agentDir,
      '--lease-scope', sandbox.projectKey,
      '--open-url-socket', join(paths.runtimeDir, 'open-url.sock'),
      '--read-only-auth',
    ]);
    expect(options).toMatchObject({
      cwd: project,
      detached: true,
      env: {
        NONO_NO_SAVE_PROMPT: '1',
        NONO_NO_UPDATE_CHECK: '1',
        TMPDIR: sandbox.tmpDir,
        XDG_CACHE_HOME: own('cache'),
        npm_config_cache: join(own('cache'), 'npm'),
        PATH: process.env.PATH,
      },
    });
    expect(options.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(JSON.parse(await readFile(NONO_PROFILE_FILE, 'utf8'))).toMatchObject({
      extends: 'default',
      groups: { exclude: ['system_write_linux'] },
      security: { signal_mode: 'isolated', capability_elevation: false },
      linux: { af_unix_mediation: 'pathname' },
      workdir: { access: 'none' },
    });
  });

  it('keeps the server\'s own settings and the daemon credential out of the sandbox\'s reach', async () => {
    Object.assign(env, {
      PICHAMBER_UI_PASSWORD: 'ui-password',
      PICHAMBER_JWT_SECRET: 'jwt-secret',
      PICHAMBER_TUNNEL_TOKEN: 'tunnel-token',
      PICHAMBER_PI_SESSION_DAEMON_ENDPOINT: '/tmp/main-daemon.sock',
      PICHAMBER_ADDED_LATER: 'not listed, so not passed',
    });
    const sandbox = await prepare();
    const supervisor = await createSupervisor({ sandbox });
    const { options } = await launch(supervisor);
    expect(Object.keys(options.env).filter((name) => name.startsWith('PICHAMBER_')).sort()).toEqual(['PICHAMBER_DATA_DIR', 'PICHAMBER_PI_AGENT_DIR']);
    expect(options.env.PICHAMBER_PI_AGENT_DIR).toBe(sandbox.agentDir);

    // The server sends it on every request, so sandboxed code that could
    // write the file could have it sent elsewhere.
    const { credentialFile } = supervisor.paths;
    const writable = sandbox.grants.filter((grant) => grant.kind === 'readWrite').map((grant) => grant.path);
    expect(writable.filter((folder) => credentialFile.startsWith(`${folder}/`))).toEqual([]);
    expect((await readFile(credentialFile, 'utf8')).trim()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('passes PI_OFFLINE=1 into the sandbox when PICHAMBER_OFFLINE=1 while keeping PICHAMBER_OFFLINE out of sandbox env', async () => {
    env.PICHAMBER_OFFLINE = '1';
    const supervisor = await createSupervisor();
    const { options } = await launch(supervisor);
    expect(options.env.PI_OFFLINE).toBe('1');
    expect(options.env.PICHAMBER_OFFLINE).toBeUndefined();
    expect(Object.keys(options.env).filter((name) => name.startsWith('PICHAMBER_')).sort()).toEqual(['PICHAMBER_DATA_DIR', 'PICHAMBER_PI_AGENT_DIR']);
  });

  it('does not force PI_OFFLINE in the sandbox when PICHAMBER_OFFLINE is unset or false', async () => {
    env.PICHAMBER_OFFLINE = 'false';
    const supervisor = await createSupervisor();
    const { options } = await launch(supervisor);
    expect(options.env.PI_OFFLINE).toBeUndefined();
  });

  it('is another daemon\'s once the hosts or folders change', async () => {
    const keyFor = async (options) => (await createSupervisor({ sandbox: await prepare(options) })).paths.profileKey;
    const key = await keyFor();
    expect(await keyFor()).toBe(key);
    for (const options of [{ allowHosts: ['api.openai.com'] }, { extraFolders: [] }]) {
      const other = await keyFor(options);
      expect(other).not.toBe(key);
      expect(other.slice(0, -12)).toBe(key.slice(0, -12));
    }
  });

  it('is the plain one without a sandbox', async () => {
    const supervisor = createPiSessionDaemonSupervisor({ ...quietHost(), cwd: project });
    const { command, args, options } = await launch(supervisor);
    expect(supervisor.paths.profileKey).toBe('web-p3000');
    expect([command, ...args.slice(0, 3)]).toEqual(['/opt/node/bin/node', DAEMON_ENTRYPOINT, '--endpoint', supervisor.paths.endpoint]);
    expect(args).toContain(agentDir);
    expect(options.env).toEqual(env);
  });
});

describe('what sandboxed code left behind', () => {
  it('is never followed or waited on in place of the state file', async () => {
    const supervisor = await createSupervisor();
    await launch(supervisor);
    const { stateFile, endpoint, profileKey } = supervisor.paths;
    const forged = join(root, 'forged-state.json');
    await writeFile(forged, JSON.stringify({ protocolVersion: 1, pid: 4242, endpoint, profileKey, startedAt: new Date().toISOString() }));
    // A pipe would block a plain read until something wrote to it.
    for (const plant of [() => symlink(forged, stateFile), () => execFileSync('mkfifo', [stateFile])]) {
      await rm(stateFile, { force: true });
      await plant();
      await expect(supervisor.request('sessions.list', {})).rejects.toMatchObject({ code: expect.stringMatching(/^DAEMON_/) });
    }
  });

  it('cannot make the server write through its links into Pi\'s real folders', async () => {
    const { agentDir: shadow } = await prepare();
    const extensions = join(agentDir, 'extensions');
    for (const name of ['sessions', '.pichamber']) {
      await rm(join(shadow, name), { recursive: true, force: true });
      await symlink(extensions, join(shadow, name));
    }
    await prepare();
    // The main daemon, outside any sandbox, loads every folder in here.
    expect(await readdir(extensions)).toEqual([]);
    expect(await readlink(getPiSessionDirectory({ cwd: project, agentDir: shadow }))).toBe(getPiSessionDirectory({ cwd: project, agentDir }));
  });
});

it('gives the sandbox an agent folder of links to the real Pi files, however often it is prepared', async () => {
  const { agentDir: shadow, projectKey } = await prepare();
  for (const name of ['settings.json', 'auth.json', 'extensions']) expect(await readlink(join(shadow, name))).toBe(join(agentDir, name));
  await expect(readlink(join(shadow, 'models.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  // `sessions` leads to a folder beside the shadow that the sandbox may only
  // read, and that one holds the link of each session folder.
  expect(await readlink(join(shadow, 'sessions'))).toBe(join(dataDir, 'pi', 'sandbox', projectKey, 'sessions'));
  for (const cwd of [project, worktree]) {
    expect(await readlink(getPiSessionDirectory({ cwd, agentDir: shadow }))).toBe(getPiSessionDirectory({ cwd, agentDir }));
  }
  expect(await prepare()).toMatchObject({ agentDir: shadow });
});

describe('its temp folder', () => {
  it('is short enough for the sockets nono binds there, private, and the same every time', async () => {
    const { tmpDir } = await prepare({ tmpParent: undefined });
    try {
      // What nono's longest socket name leaves of Linux's 107 bytes.
      expect(Buffer.byteLength(tmpDir)).toBeLessThanOrEqual(28);
      expect((await lstat(tmpDir)).mode & 0o777).toBe(0o700);
      expect((await prepare({ tmpParent: undefined })).tmpDir).toBe(tmpDir);
      // Cleaned up by the system.
      await rm(tmpDir, { recursive: true });
      expect((await prepare({ tmpParent: undefined })).tmpDir).toBe(tmpDir);
      expect((await lstat(tmpDir)).mode & 0o777).toBe(0o700);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it.each([
    ['a link', (path) => symlink(agentDir, path)],
    ['a file', (path) => writeFile(path, '')],
    ['open to others', async (path) => { await mkdir(path); await chmod(path, 0o777); }],
  ])('is never what took its place: %s', async (_name, plant) => {
    const { tmpDir } = await prepare();
    await rm(tmpDir, { recursive: true });
    await plant(tmpDir);
    const next = await prepare();
    expect(next.tmpDir).not.toBe(tmpDir);
    expect(next.grants.map((grant) => grant.path)).not.toContain(tmpDir);
    expect((await prepare()).tmpDir).toBe(next.tmpDir);
  });

  it('is only ever one PiChamber named', async () => {
    const { projectKey } = await prepare();
    await writeFile(join(dataDir, 'pi', 'sandbox', projectKey, 'tmp-path'), agentDir);
    expect((await prepare()).tmpDir).toMatch(new RegExp(`^${tmpParent}/pcs-`));
  });
});

describe('a sandbox is refused', () => {
  it.each([80, 443, 3000])('with the local port %i', async (port) => {
    await expect(prepare({ allowLocalPorts: [port] })).rejects.toMatchObject({ code: 'SANDBOX_PORT_REFUSED' });
  });

  it('for a folder that holds or is inside PiChamber\'s data or Pi\'s config, by any spelling', async () => {
    const linkTo = async (target, name) => {
      await symlink(target, join(root, name));
      return join(root, name);
    };
    const rootLink = await linkTo(root, 'root-link');
    const reaching = [root, rootLink, dataDir, join(dataDir, 'pi'), agentDir, join(agentDir, 'extensions'), join(root, 'home'),
      await linkTo(dataDir, 'data-link'), await linkTo(join(agentDir, 'extensions'), 'agent-link')];
    for (const path of reaching) {
      await expect(prepare({ extraFolders: [{ path, access: 'read' }] }), `extra ${path}`).rejects.toMatchObject({ code: 'SANDBOX_GRANT_REFUSED' });
      await expect(prepare({ projectRoot: path }), `project ${path}`).rejects.toMatchObject({ code: 'SANDBOX_GRANT_REFUSED' });
    }
    // A worktree PiChamber made is in its data folder, and is a project.
    expect(await prepare({ projectRoot: worktree })).toMatchObject({ cwd: worktree });
  });

  it('when nono cannot sandbox here, and nothing runs instead', async () => {
    nono = await writeNono('echo "nono: Setup error: Landlock is not available: Sandbox initialization failed"; exit 1');
    await expect(createSupervisor()).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE', reason: 'NO_LANDLOCK' });
    expect(spawns).toEqual([]);
  });

  it('as soon as nono ends without starting the daemon', async () => {
    const supervisor = await createSupervisor({
      daemonReadyTimeoutMs: 60_000,
      spawn: () => ({ pid: 1, unref() {}, once(event, listener) { if (event === 'exit') queueMicrotask(listener); } }),
    });
    await expect(supervisor.start()).rejects.toMatchObject({ code: 'SANDBOX_LAUNCH_FAILED' });
  });

  it('with the daemon\'s own reason when it recorded one and ended during a probe', async () => {
    let end;
    const record = (state) => {
      const { stateFile, endpoint, profileKey } = supervisor.paths;
      writeFileSync(stateFile, JSON.stringify({ protocolVersion: 1, pid: 1, endpoint, profileKey, ...state }), { mode: 0o600 });
    };
    const supervisor = await createSupervisor({
      daemonReadyTimeoutMs: 5_000,
      spawn: () => {
        record({ state: 'ready', startedAt: new Date().toISOString() });
        return { pid: 1, unref() {}, once(event, listener) { if (event === 'exit') end = listener; } };
      },
      request: async () => {
        record({ state: 'failed', error: { code: 'MALFORMED_SESSION_JSONL' } });
        end();
        throw Object.assign(new Error('refused'), { code: 'DAEMON_CONNECTION_REFUSED' });
      },
    });
    await expect(supervisor.start()).rejects.toMatchObject({ code: 'MALFORMED_SESSION_JSONL' });
  });

  it('when its socket path does not fit a Unix socket address, which is shorter on macOS', async () => {
    await expect(createSupervisor({ env: { ...env, XDG_RUNTIME_DIR: join(root, 'r'.repeat(60)) } })).rejects.toMatchObject({ code: 'SANDBOX_ENDPOINT_TOO_LONG' });
    delete env.XDG_RUNTIME_DIR;
    const macHome = '/Users/a-long-user-name/.config/pichamber';
    const { paths } = await createSupervisor({ dataDir: macHome, platform: 'darwin' });
    expect(paths.endpoint).toMatch(new RegExp(`^${macHome}/runtime/pi-daemons/sbx-[0-9a-f]{16}/daemon\\.sock$`));

    const longDataDir = `/${'d'.repeat(104 - SOCKET_NAME.length - 1)}`;
    const linux = await createSupervisor({ dataDir: longDataDir, platform: 'linux' });
    expect(Buffer.byteLength(linux.paths.endpoint)).toBe(104);
    expect(Buffer.byteLength(linux.paths.openUrlSocket)).toBe(106);
    await expect(createSupervisor({ dataDir: longDataDir, platform: 'darwin' })).rejects.toMatchObject({ code: 'SANDBOX_ENDPOINT_TOO_LONG' });

    // Also fail when daemon.sock fits (106 on Linux, 102 on macOS) but the
    // two-byte-longer open-url.sock exceeds the Unix socket address limit.
    const openUrlTooLongLinux = `/${'d'.repeat(106 - SOCKET_NAME.length - 1)}`;
    await expect(createSupervisor({ dataDir: openUrlTooLongLinux, platform: 'linux' })).rejects.toMatchObject({ code: 'SANDBOX_ENDPOINT_TOO_LONG' });
    const openUrlTooLongMac = `/${'d'.repeat(102 - SOCKET_NAME.length - 1)}`;
    await expect(createSupervisor({ dataDir: openUrlTooLongMac, platform: 'darwin' })).rejects.toMatchObject({ code: 'SANDBOX_ENDPOINT_TOO_LONG' });
    expect(spawns).toEqual([]);
  });
});
