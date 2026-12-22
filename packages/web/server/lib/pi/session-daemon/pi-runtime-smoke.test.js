// Starts the pinned Pi SDK, the Pi CLI and the foreground backend as real
// processes. CI runs this once per runtime, named by PICHAMBER_TEST_RUNTIME.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPiSessionDaemonSupervisor } from './supervisor.js';

const PI_PACKAGE = '@earendil-works/pi-coding-agent';
const WEB_PACKAGE = new URL('../../../../package.json', import.meta.url);
const isWindows = process.platform === 'win32';
const runtime = process.env.PICHAMBER_TEST_RUNTIME?.trim() || process.execPath;

const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));

/** The installed Pi package: its version, and the CLI its `bin.pi` names. */
const findPiPackage = async () => {
  let folder = dirname(fileURLToPath(import.meta.resolve(PI_PACKAGE)));
  while (folder !== dirname(folder)) {
    const manifest = await readJson(join(folder, 'package.json')).catch(() => null);
    if (manifest?.name === PI_PACKAGE) return { version: manifest.version, cli: resolve(folder, manifest.bin.pi) };
    folder = dirname(folder);
  }
  throw new Error(`${PI_PACKAGE} is not installed.`);
};

const freePort = async () => {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
};

describe('the selected runtime', () => {
  let root;
  let env;
  let keepRoot;

  beforeEach(async () => {
    keepRoot = false;
    root = await mkdtemp(join(tmpdir(), 'pichamber-smoke-'));
    const folder = Object.fromEntries(['cwd', 'home', 'agent', 'sessions', 'run', 'config', 'share', 'cache', 'tmp', 'data']
      .map((name) => [name, join(root, name)]));
    await Promise.all(Object.values(folder).map((path) => mkdir(path)));
    // Only what is listed here: no credentials, and nothing of the user's own.
    env = {
      PATH: isWindows ? `${dirname(runtime)}${delimiter}${process.env.PATH ?? ''}` : dirname(runtime),
      HOME: folder.home,
      USERPROFILE: folder.home,
      TMPDIR: folder.tmp,
      TEMP: folder.tmp,
      TMP: folder.tmp,
      XDG_RUNTIME_DIR: folder.run,
      XDG_CONFIG_HOME: folder.config,
      XDG_DATA_HOME: folder.share,
      XDG_CACHE_HOME: folder.cache,
      PI_CODING_AGENT_DIR: folder.agent,
      PI_CODING_AGENT_SESSION_DIR: folder.sessions,
      PICHAMBER_DATA_DIR: folder.data,
      PICHAMBER_PI_AGENT_DIR: folder.agent,
      PI_OFFLINE: '1',
      PI_SKIP_VERSION_CHECK: '1',
      NO_COLOR: '1',
      TERM: 'dumb',
    };
    for (const name of isWindows ? ['SystemRoot', 'SystemDrive', 'PATHEXT'] : []) {
      if (process.env[name]) env[name] = process.env[name];
    }
  });

  afterEach(async () => {
    if (!keepRoot) await rm(root, { recursive: true, force: true });
  });

  /** Run to the end and give the output; anything unexpected on stderr fails. */
  const run = (args, input) => {
    const result = spawnSync(runtime, args, {
      cwd: join(root, 'cwd'), env, input, timeout: 20_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, encoding: 'utf8',
    });
    // Without credentials Pi warns, over several lines, that it has no models.
    const stderr = result.stderr?.replace(/^Warning: No models available\..*\r?\n(?:[ \t]+.*(?:\r?\n|$))*/m, '');
    expect({ error: result.error, status: result.status, stderr }).toEqual({ error: undefined, status: 0, stderr: '' });
    return result.stdout;
  };

  it('loads the Pi SDK, at exactly the version PiChamber pins', async () => {
    expect(isAbsolute(runtime)).toBe(true);
    const probe = join(root, 'probe.mjs');
    await writeFile(probe, `
      import * as sdk from ${JSON.stringify(import.meta.resolve(PI_PACKAGE))};
      const kinds = [sdk.createAgentSession, sdk.SessionManager, sdk.ModelRuntime].map((value) => typeof value);
      process.stdout.write(JSON.stringify([sdk.VERSION, ...kinds]));
    `);
    const pinned = (await readJson(WEB_PACKAGE)).dependencies[PI_PACKAGE];
    expect(JSON.parse(run([probe]))).toEqual([pinned, 'function', 'function', 'function']);
    expect((await findPiPackage()).version).toBe(pinned);
  }, 30_000);

  it('runs the Pi CLI, which prints its help and answers over rpc', async () => {
    const { cli } = await findPiPackage();
    expect(run([cli, '--help'])).toMatch(/Usage:[^]*--mode[^]*rpc/);
    const output = run([cli, '--mode', 'rpc', '--no-session', '--offline'], `${JSON.stringify({ type: 'get_state', id: 'smoke' })}\n`);
    const answers = output.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    expect(answers.find((answer) => answer.id === 'smoke'))
      .toMatchObject({ type: 'response', command: 'get_state', success: true, data: { isStreaming: false } });
  }, 50_000);

  /**
   * Stop the daemon the backend left behind, through its own socket. Nothing
   * is ever killed by a process id read from a file: it may be someone else's.
   */
  const stopDaemon = async (port) => {
    const { version } = await readJson(WEB_PACKAGE);
    const supervisor = createPiSessionDaemonSupervisor({ env, cwd: join(root, 'cwd'), dataDir: join(root, 'data'), port, version });
    if (!await stat(supervisor.paths.stateFile).catch(() => null)) return;
    await supervisor.stop().catch(async (error) => {
      // It still belongs to the backend that just exited: take it over first.
      if (error?.code !== 'DAEMON_OWNERSHIP_MISMATCH') throw error;
      await supervisor.start();
      await supervisor.stop();
    });
  };

  it('starts the foreground backend, whose daemon runs on the same runtime', async () => {
    const port = await freePort();
    const [probe, probeLog] = [join(root, 'probe.mjs'), join(root, 'probe.log')];
    // Every process started writes down which program it is and what runs it.
    await writeFile(probe, `
      import { appendFileSync } from 'node:fs';
      appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify([process.argv[1], process.execPath]) + '\\n');
    `);
    const preload = `--import ${pathToFileURL(probe).href}`;
    const cli = fileURLToPath(new URL('../../../../bin/cli.js', import.meta.url));
    const args = ['--import', probe, cli, 'serve', '--foreground', '--port', String(port), '--host', '127.0.0.1', '--api-only'];
    const backend = spawn(runtime, args, {
      cwd: join(root, 'cwd'),
      // Without a PATH, the daemon can only start by the runtime's full path.
      env: { ...env, NODE_OPTIONS: preload, BUN_OPTIONS: preload, ...(isWindows ? {} : { PATH: '' }) },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(backend, 'close');
    closed.catch(() => {});
    let output = '';
    for (const stream of [backend.stdout, backend.stderr]) stream.on('data', (chunk) => { output += chunk; });

    try {
      const answer = await vi.waitFor(async () => {
        const response = await fetch(`http://127.0.0.1:${port}/api/pi/runtime`, { signal: AbortSignal.timeout(5_000) });
        const text = await response.text();
        if (response.status !== 200) throw new Error(`${response.status}: ${text}\n${output}`);
        return text;
      }, { timeout: 30_000, interval: 250 });
      expect(JSON.parse(answer)).toMatchObject({ state: 'ready', protocolVersion: 1, capabilities: expect.arrayContaining(['sessions.list']) });
      expect(answer).not.toContain(root);
      expect(answer).not.toContain('credential');

      const started = (await readFile(probeLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
      for (const program of ['cli.js', 'daemon-process.js']) {
        const execPath = started.find(([script]) => script?.endsWith(program))?.[1];
        expect(await realpath(execPath), program).toBe(await realpath(runtime));
      }
    } finally {
      // If something may still run in the folder, it is left where it is.
      keepRoot = true;
      backend.kill('SIGTERM');
      const force = setTimeout(() => backend.kill('SIGKILL'), 20_000);
      await closed;
      clearTimeout(force);
      await stopDaemon(port);
      keepRoot = false;
    }
  }, 90_000);
});
