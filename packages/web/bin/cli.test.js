import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import { isModuleCliExecution } from './cli-entry.js';
import { commands } from './cli.js';
import { LOCAL, freePort, jsonFrom, recordRun, startProcess, startServer, useTempDataDir } from './cli.test-kit.js';
import { resolveTargetPort } from './lib/cli-api-target.js';
import { parseArgs, showStartupHelp } from './lib/cli-args.js';
import { EXIT_CODE } from './lib/cli-errors.js';
import {
  discoverLifecycleInstances,
  discoverPiChamberInstanceOnPort,
  discoverRunningInstances,
  discoverUnconfirmedRegistryInstanceOnPort,
  inspectTunnelAttachability,
} from './lib/cli-lifecycle.js';
import { assertAuthenticatedNetworkExposure, resolveServeHost, resolveServeUiPassword } from './lib/cli-network.js';
import { isOpenchamberProcessRunning, isPiChamberCmdline } from './lib/cli-process.js';
import { formatStartupServeCommand } from './lib/cli-startup.js';
import { ensureTunnelProfilesMigrated, writeTunnelProfilesToDisk } from './lib/cli-tunnel-profiles.js';
import { collectInteractiveServeOptions, hasExplicitServeConfiguration } from './lib/commands-serve.js';
import { collectInteractiveStartupOptions, hasExplicitStartupConfiguration, startupCommand } from './lib/commands-startup.js';

const dataDir = useTempDataDir();

const runCli = (...args) => spawnSync(process.execPath, [new URL('./cli.js', import.meta.url).pathname, ...args], { encoding: 'utf8' });
const usageError = expect.objectContaining({ exitCode: EXIT_CODE.USAGE_ERROR });
const authError = expect.objectContaining({ exitCode: EXIT_CODE.AUTH_CONFIG_ERROR });
const PUBLIC_URL = 'https://pichamber.example.com';

/** A real process started from a PiChamber checkout, which is how the CLI tells its own servers apart. */
const startCheckoutProcess = async (code = '') => {
  const script = path.join(dataDir(), 'PiChamber', 'packages', 'web', 'server', 'index.js');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, `setInterval(() => {}, 1000); ${code}`);
  return startProcess(process.execPath, [script, 'serve']);
};

describe('arguments', () => {
  it.each([
    [['serve', '--daemon'], {}],
    [['serve', '-d'], {}],
    [['serve', '--lan', '--port', '3002'], { lan: true, host: '0.0.0.0', port: 3002 }],
    [['serve', '--hostname', '0.0.0.0'], { host: '0.0.0.0' }],
    [['serve', '--tailscale', '--https-port=10000'], { tailscale: true, httpsPort: 10000 }],
    [['serve', '--ui-password'], { explicitUiPassword: true, uiPassword: '' }],
    [['serve', '--public-url', `${PUBLIC_URL}/`], { publicUrl: PUBLIC_URL }],
    [['serve', '--public-url=http://box.lan:8080'], { publicUrl: 'http://box.lan:8080' }],
    [['connect-url', '--server', PUBLIC_URL, '--port', '3002'], { server: PUBLIC_URL, port: 3002 }],
    [['connect-url', '--server-url=http://homebridge:3002'], { server: 'http://homebridge:3002' }],
    [['connect-url', '--relay', '--name', 'My laptop'], { relay: true, name: 'My laptop' }],
    [['connect-url', '--api-only'], { apiOnly: true }],
    [['pair', '--tailscale', '--public', '--https-port', '8443'], { tailscale: true, public: true, httpsPort: 8443 }],
    [['startup', 'enable', '--api-only', '--lan', '--port', '3002', '--ui-password', 'secret'], { apiOnly: true, lan: true, host: '0.0.0.0', port: 3002, uiPassword: 'secret' }],
    [['tunnel', 'start', '--port', '3002', '--api-only', '--lan', '--ui-password', 'secret'], { port: 3002, apiOnly: true, host: '0.0.0.0', uiPassword: 'secret' }],
    [['tunnel', 'start', '--hostname', 'app.example.com'], { hostname: 'app.example.com', host: undefined }],
    [['update', '--yes'], { yes: true }],
    [['update', '-y', '--channel', 'rc'], { yes: true, channel: 'rc' }],
    [['update', '--update-worker', '--update-job-id', 'job-id'], { updateWorker: true, updateJobId: 'job-id' }],
  ])('reads %j', (argv, options) => {
    const parsed = parseArgs(argv);
    expect(parsed).toMatchObject({ command: argv[0], explicitCommand: true, removedFlagErrors: [], options });
    expect(commands[parsed.command]).toBeTypeOf('function');
  });

  it('tells actions, help, and a bare call apart', () => {
    expect(parseArgs(['startup', 'enable']).startupAction).toBe('enable');
    expect(parseArgs(['tunnel', 'start']).subcommand).toBe('start');
    expect(parseArgs(['pair', '--help']).helpRequested).toBe(true);
    expect(parseArgs([])).toMatchObject({ command: 'serve', explicitCommand: false });
  });

  it.each([
    [['serve', '--public-url']],
    [['serve', '--public-url', 'https://example.com/pichamber']],
    [['serve', '--public-url', 'ftp://example.com']],
    [['pair', '--https-port', '3000']],
    [['serve', '--https-port', 'bogus']],
    [['update', '--channel', 'nightly']],
    [['serve', '--channel', 'rc']],
    [['logs', '--lines', 'not-a-number']],
    [['logs', '--lines', '0']],
  ])('refuses %j', (argv) => {
    let error;
    try { parseArgs(argv); } catch (caught) { error = caught; }
    expect(error).toEqual(usageError);
  });

  it('answers in one format, with the exit code, when run for real', () => {
    const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(runCli('version')).toMatchObject({ status: 0, stdout: `${version}\n`, stderr: '' });
    const json = (...args) => {
      const { status, stdout, stderr } = runCli(...args, '--json');
      return [status, stderr, JSON.parse(stdout)];
    };
    expect(json('version')).toEqual([0, '', expect.objectContaining({ status: 'ok', version })]);
    expect(json('--port')).toEqual([2, '', expect.objectContaining({ status: 'error', error: expect.objectContaining({ message: 'Missing value for --port.' }) })]);
    expect(json('tunnel', 'start', '--mode', 'quick')).toEqual([2, '', expect.objectContaining({ status: 'error', error: expect.objectContaining({ code: 'quick_tunnel_removed' }) })]);
    expect(runCli('tunnel', 'start', '--mode', 'quick', '--port', '3003')).toMatchObject({ status: 2, stderr: expect.stringContaining('Quick tunnels were removed') });
  });

  it('knows when it is the program being run', () => {
    const cli = path.join(dataDir(), 'cli.js');
    const link = path.join(dataDir(), 'link');
    fs.writeFileSync(cli, '');
    fs.symlinkSync(cli, link);
    const url = pathToFileURL(cli).href;
    const broken = () => { throw new Error('no realpath'); };
    expect([
      isModuleCliExecution(cli, url), isModuleCliExecution(link, url), isModuleCliExecution(cli, url, broken),
      isModuleCliExecution('/home/me/.local/bin/pichamber', url, undefined, 'pichamber'),
    ]).toEqual([true, true, true, true]);
    expect([
      isModuleCliExecution('/tmp/other.js', url), isModuleCliExecution('', url), isModuleCliExecution(cli),
      isModuleCliExecution('/home/me/.local/bin/other', url, undefined, 'pichamber'),
    ]).toEqual([false, false, false, false]);
  });
});

describe('setting up a server', () => {
  /** Answers each prompt in turn. */
  const prompts = (...answers) => {
    const next = async () => answers.shift();
    return { select: next, text: next, password: next, confirm: next, isCancel: (value) => value === 'CANCEL', cancel: vi.fn() };
  };

  it('collects serve and startup choices from prompts', async () => {
    const lan = { host: '0.0.0.0', lan: true, port: 8080, explicitPort: true, uiPassword: '', explicitUiPassword: true };
    expect(await collectInteractiveServeOptions({ port: 3000 }, prompts('lan', '8080', 'generate', 'api', 'daemon', true))).toMatchObject({ ...lan, apiOnly: true, foreground: false });
    expect(await collectInteractiveStartupOptions({ port: 3000 }, prompts('lan', '8080', 'generate', true))).toMatchObject(lan);
    expect(await collectInteractiveStartupOptions({ port: 3000 }, prompts('local', '3000', 'enter', 'secret', 'secret', true)))
      .toMatchObject({ host: LOCAL, lan: false, port: 3000, uiPassword: 'secret', explicitUiPassword: true });
    const cancelled = prompts('CANCEL');
    expect(await collectInteractiveStartupOptions({ port: 3000 }, cancelled)).toBeNull();
    expect(cancelled.cancel).toHaveBeenCalled();
  });

  it('asks nothing once a flag configures the server', () => {
    for (const flag of ['explicitPort', 'foreground', 'apiOnly']) expect([flag, hasExplicitServeConfiguration({ [flag]: true })]).toEqual([flag, true]);
    for (const flag of ['explicitPort', 'lan', 'explicitUiPassword']) expect([flag, hasExplicitStartupConfiguration({ [flag]: true })]).toEqual([flag, true]);
    expect([hasExplicitServeConfiguration({ port: 3000 }), hasExplicitStartupConfiguration({ port: 3000 })]).toEqual([false, false]);
  });

  it('writes the startup command without the password', () => {
    expect(formatStartupServeCommand({ port: 8080 })).toBe('pichamber serve --foreground --port 8080');
    expect(formatStartupServeCommand({ port: 8080, publicUrl: PUBLIC_URL })).toBe(`pichamber serve --foreground --port 8080 --public-url ${PUBLIC_URL}`);
    expect(formatStartupServeCommand({ lan: true, host: '0.0.0.0', port: 3002, uiPassword: 'secret' })).toBe('pichamber serve --foreground --port 3002 --lan --ui-password');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    showStartupHelp();
    const help = log.mock.calls.join('\n');
    for (const flag of ['--lan', '--port <port>', '--ui-password']) expect(help).toContain(flag);
  });

  it('refuses an unusable public URL from the environment', async () => {
    vi.stubEnv('PICHAMBER_PUBLIC_URL', 'https://example.com/pichamber');
    await expect(startupCommand({ port: 3000, explicitPort: true, json: true }, 'enable')).rejects.toEqual(usageError);
  });

  it('needs a password before others can reach it', () => {
    const allowed = (options) => {
      try { assertAuthenticatedNetworkExposure(options); return true; } catch { return false; }
    };
    const cases = [
      [{ host: LOCAL }, true], [{ host: 'localhost' }, true], [{ host: '::1' }, true],
      [{ host: '0.0.0.0' }, false], [{ host: '192.168.1.10' }, false], [{ host: '0.0.0.0', uiPassword: 'secret' }, true],
      [{ host: LOCAL, publicUrl: PUBLIC_URL }, false], [{ host: LOCAL, publicUrl: PUBLIC_URL, uiPassword: 'secret' }, true],
      [{ host: LOCAL, publicUrl: 'http://localhost:3000' }, true],
    ];
    expect(cases.map(([options]) => [options, allowed(options)])).toEqual(cases);
    // Only the environment can waive it.
    vi.stubEnv('PICHAMBER_ALLOW_UNAUTHENTICATED_LAN', 'true');
    expect(cases.every(([options]) => allowed(options))).toBe(true);
  });

  it('makes a readable password only when the flag has no value', () => {
    const generate = () => resolveServeUiPassword({ uiPassword: '', explicitUiPassword: true });
    expect(resolveServeUiPassword({ uiPassword: 'secret', explicitUiPassword: true })).toEqual({ password: 'secret', generated: false });
    expect(resolveServeUiPassword({ explicitUiPassword: false })).toEqual({ password: undefined, generated: false });
    // No 0/O or 1/I/l, which look alike.
    expect(generate()).toEqual({ password: expect.stringMatching(/^[A-HJ-NP-Za-km-z2-9]{16}$/), generated: true });
    expect(generate().password).not.toBe(generate().password);
  });

  it('takes the host from --host, then the environment', () => {
    vi.stubEnv('PICHAMBER_HOST', '192.0.2.20');
    expect([resolveServeHost(undefined), resolveServeHost('192.0.2.21')]).toEqual(['192.0.2.20', '192.0.2.21']);
  });
});

describe('talking to a running server', () => {
  it('picks the server to talk to', async () => {
    const target = (options, { desktop = null, found = [], healthy } = {}) => resolveTargetPort(options, {
      discoverDesktopInstance: async () => desktop,
      discoverLifecycleInstances: async () => found,
      isServerHealthReady: async (port) => port === healthy,
    });
    const desktop = { port: 4500 };
    expect(await target({ explicitPort: true, port: 4567 }, { desktop })).toBe(4567);
    expect(await target({}, { desktop, found: [{ port: 3001 }] })).toBe(4500);
    expect(await target({}, { found: [{ port: 3002 }] })).toBe(3002);
    expect(await target({}, { healthy: 3000 })).toBe(3000);
    await expect(target({}, { found: [{ port: 3001 }, { port: 3002 }] })).rejects.toThrow('Multiple PiChamber instances are running');
  });

  it('starts tunnels only in a mode that is named and still exists', async () => {
    const tunnel = (options, action = 'start') => commands.tunnel({ json: true, explicitPort: true, port: 3003, provider: 'cloudflare', ...options }, action);
    expect(ensureTunnelProfilesMigrated()).toEqual([]);
    expect(await jsonFrom(async () => tunnel({ port: await freePort() }, 'providers'))).toMatchObject({ providers: [{ provider: 'cloudflare' }] });
    expect(await jsonFrom(() => tunnel({ dryRun: true, mode: 'managed-remote', hostname: 'tunnel.example.com', token: 'test-token' })))
      .toMatchObject({ ok: true, dryRun: true, provider: 'cloudflare', mode: 'managed-remote' });
    await expect(tunnel({})).rejects.toMatchObject({ code: 'tunnel_mode_required' });
    writeTunnelProfilesToDisk([{ id: 'old', name: 'old', provider: 'cloudflare', mode: 'quick', hostname: 'old.example.com', token: 'old-token', createdAt: 1, updatedAt: 1 }]);
    await expect(tunnel({ profile: 'old' })).rejects.toMatchObject({ code: 'quick_tunnel_removed' });
  });

  it('takes over the tunnels an older version saved, and forgets a removed one for good', async () => {
    const old = (id) => ({ id, name: 'Box', hostname: `${id}.example.com`, token: 'made-up', updatedAt: 1 });
    fs.writeFileSync(path.join(dataDir(), 'cloudflare-managed-remote-tunnels.json'), JSON.stringify({ version: 1, tunnels: [old('one'), null, old('two')] }));
    expect(ensureTunnelProfilesMigrated()).toMatchObject([{ id: 'one', name: 'Box', provider: 'cloudflare', mode: 'managed-remote' }, { id: 'two', name: 'Box-2' }]);
    for (const name of ['box', 'box-2']) await commands.tunnel({ quiet: true, name }, 'profile', 'remove');
    expect(ensureTunnelProfilesMigrated()).toEqual([]);
  });

  it('starts a saved tunnel, and says what keeps a mode from starting', async () => {
    const { port, seen } = await startServer({ routes: {
      'POST /api/pichamber/tunnel/start': { ok: true, url: 'https://box.example.com', mode: 'managed-remote', provider: 'cloudflare' },
      'GET /api/pichamber/tunnel/check': { available: true, provider: 'cloudflare', version: '1', dependency: 'cloudflared' },
    } });
    await recordRun(port, { pid: process.pid });
    const tunnel = (options, action) => jsonFrom(() => commands.tunnel({ json: true, explicitPort: true, port, ...options }, action));
    const missingConfig = { configPath: path.join(dataDir(), 'none.yml') };
    expect(await tunnel(missingConfig, 'doctor')).toMatchObject({
      ports: [{ port, available: true }],
      provider: { id: 'cloudflare', checks: [{ id: 'dependency', status: 'pass' }] },
      modes: [{ mode: 'managed-remote', ready: false, blockers: [expect.stringMatching(/hostname/), expect.stringMatching(/token/)] }, { mode: 'managed-local', ready: false }],
    });
    writeTunnelProfilesToDisk([{ id: 'box', name: 'box', provider: 'cloudflare', mode: 'managed-remote', hostname: 'box.example.com', token: 'made-up', createdAt: 1, updatedAt: 1 }]);
    expect((await tunnel({ ...missingConfig, profile: 'box' }, 'doctor')).modes[0]).toEqual({ mode: 'managed-remote', ready: true, blockers: [] });
    expect(await tunnel({ profile: 'box' }, 'start')).toMatchObject({ ok: true, url: 'https://box.example.com' });
    expect(seen).toContain('POST /api/pichamber/tunnel/start');
  });
});

describe('telling PiChamber\'s processes from others', () => {
  it.each([
    'node /usr/local/lib/node_modules/@pi-chamber/web/bin/cli.js serve',
    'node /usr/local/lib/node_modules/@pi-chamber/web/server/index.js --port 9090',
    '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@pi-chamber\\web\\server\\index.js" --port 9090',
    '/usr/local/bin/pichamber serve --port 3000',
    'C:\\Users\\u\\AppData\\Roaming\\npm\\pichamber.cmd serve',
    'bun /home/u/projects/PiChamber/packages/web/bin/cli.js serve',
    'node /home/u/projects/PiChamber/packages/web/server/index.js --port 3001',
  ])('knows %s', (cmdline) => {
    expect(isPiChamberCmdline(cmdline)).toBe(true);
  });

  // A reused pid must never be stopped (#1721).
  it.each([
    'node /home/herjarsa/npm-global/bin/agentmemory',
    'vi /tmp/pichamber-notes.md',
    'ssh pichamber@example.com',
    'node /home/u/.npm-global/lib/node_modules/some-pichamber-helper/index.js',
    '/bin/sh -c "echo pichamber"',
    'node /tmp/unrelated.js pichamber',
    'python task.py --label pichamber',
    'node /usr/local/bin/pichamber.cmd serve',
    'node ./cli.js serve',
    'node ./server/index.js',
    'bun /home/u/projects/openchamber/packages/web/server/index.js --port 3001',
    'node /home/u/.npm-global/lib/node_modules/openchamber/server/index.js',
    '',
    null,
  ])('leaves %s alone', (cmdline) => {
    expect(isPiChamberCmdline(cmdline)).toBe(false);
  });

  // Only Linux and macOS can tell what a pid belongs to.
  it.skipIf(process.platform === 'win32')('looks at what is really running under a pid', async () => {
    const [ours, other] = [await startCheckoutProcess(), await startProcess('sleep', ['30'])];
    await vi.waitFor(() => expect(isOpenchamberProcessRunning(ours.pid)).toBe(true));
    expect([isOpenchamberProcessRunning(other.pid), isOpenchamberProcessRunning(2147483646)]).toEqual([false, false]);
  });
});

describe('finding running servers', () => {
  const PORT = 45123;
  const PID = 12345;
  /** Answers a probe with `hosts[hostname]`: the server's info, or no server. */
  const probe = (hosts, asked = []) => async (url) => {
    const { hostname } = new URL(String(url));
    asked.push(hostname);
    const info = typeof hosts === 'function' ? hosts(hostname) : hosts;
    return { ok: Boolean(info), json: async () => info ?? null };
  };
  const running = (pid, source = 'registry+probe') => [expect.objectContaining({ port: PORT, pid, runtime: 'web', source })];

  // [what the pid is, what answers on the port, what is found, what happens to the run files]
  it.each([
    ['another program', { runtime: 'web', pid: PID }, running(PID), 'kept'],
    ['another program', null, [], 'removed'],
    ['PiChamber', null, [], 'kept'],
    ['PiChamber', { runtime: 'web', pid: 54321 }, running(54321), 'kept'],
    ['unknown', null, [], 'kept'],
  ])('when the recorded pid is %s and the port answers %j', async (identity, info, found, files) => {
    const left = await recordRun(PORT, { pid: PID });
    const getOpenchamberProcessState = () => ({ 'another program': 'mismatched', PiChamber: 'matched', unknown: 'unknown' })[identity];
    expect(await discoverRunningInstances({ fetchImpl: probe(info), getOpenchamberProcessState })).toEqual(found);
    expect(left()).toBe(files);
  });

  // [the recorded host, which hosts answer, the hosts asked, what is found]
  it.each([
    ['none', { '192.0.2.10': PID }, ['192.0.2.10'], running(PID)],
    ['none', { [LOCAL]: PID }, ['192.0.2.10', LOCAL], running(PID)],
    // Another server on loopback is not the one bound to that host.
    ['192.0.2.10', { [LOCAL]: 54322 }, ['192.0.2.10', LOCAL], []],
  ])('asks the given host, then loopback (recorded host %s, answering %j)', async (host, answering, hosts, found) => {
    const left = await recordRun(PORT, { pid: PID, ...(host === 'none' ? {} : { host }) });
    const asked = [];
    const fetchImpl = probe((hostname) => (answering[hostname] ? { runtime: 'web', pid: answering[hostname] } : null), asked);
    expect(await discoverLifecycleInstances({ explicitPort: true, port: PORT, host: '192.0.2.10' }, { fetchImpl, getOpenchamberProcessState: () => 'matched' })).toEqual(found);
    expect([[...new Set(asked)], left()]).toEqual([hosts, 'kept']);
  });

  it('finds a server with no run files on the port it was given', async () => {
    expect(await discoverLifecycleInstances({ explicitPort: true, port: PORT }, { fetchImpl: probe({ runtime: 'web', pid: null }) })).toEqual(running(null, 'probe'));
  });

  it('takes the desktop app for itself only on its own port', async () => {
    fs.writeFileSync(path.join(dataDir(), 'settings.json'), JSON.stringify({ desktopLocalPort: 57123 }));
    const fetchImpl = probe({ runtime: 'desktop', pid: 934 });
    expect(await discoverPiChamberInstanceOnPort(3003, { fetchImpl })).toBeNull();
    expect(await discoverPiChamberInstanceOnPort(57123, { fetchImpl })).toMatchObject({ port: 57123, pid: 934, runtime: 'desktop' });
    vi.spyOn(globalThis, 'fetch').mockImplementation(fetchImpl);
    expect((await inspectTunnelAttachability(3004, { requireHealthy: false })).reason).not.toBe('desktop');
  });

  it('forgets a run whose port is free, without stopping the process', async () => {
    const child = await startCheckoutProcess();
    const port = await freePort();
    const left = await recordRun(port, { pid: child.pid, host: LOCAL });
    expect(await discoverUnconfirmedRegistryInstanceOnPort(port, { host: LOCAL })).toBeNull();
    expect([left(), child.exitCode]).toEqual(['removed', null]);
  });
});

describe('managing a server by its port', () => {
  const quiet = { quiet: true, suppressQuietOutput: true };

  it('works without run files', async () => {
    const server = await startServer();
    const at = { explicitPort: true, port: server.port };
    await expect(commands.serve({ ...at, quiet: true })).rejects.toThrow(/already running on port/);
    expect(await jsonFrom(() => commands.status({ ...at, json: true })))
      .toMatchObject({ state: 'running', runningCount: 1, instances: [{ runtime: 'unmanaged', port: server.port, pid: null }] });
    expect(server.stopped()).toBe(false);
    await commands.stop({ ...at, ...quiet });
    expect(server.stopped()).toBe(true);
  });

  it('stops a server that hangs, by its recorded process', async () => {
    const port = await freePort();
    const child = await startCheckoutProcess(`require('node:net').createServer(() => {}).listen(${port}, '${LOCAL}');`);
    await vi.waitFor(() => new Promise((resolve, reject) => {
      const socket = net.createConnection({ port, host: LOCAL }, () => { socket.destroy(); resolve(); }).once('error', reject);
    }), 5000);
    const left = await recordRun(port, { pid: child.pid, host: LOCAL });
    await commands.stop({ explicitPort: true, port, host: LOCAL, ...quiet });
    expect([left(), child.exitCode !== null || child.signalCode !== null]).toEqual(['removed', true]);
  });

  it('never stops the desktop app from an old run file', async () => {
    const server = await startServer({ runtime: 'desktop' });
    const other = await startProcess('sleep', ['30']);
    const left = await recordRun(server.port, { pid: other.pid });
    await commands.stop(quiet);
    expect([server.stopped(), left(), other.exitCode]).toEqual([false, 'removed', null]);
  });

  describe('restart', () => {
    /** Restarts a running server, recording what would be stopped and served. */
    const restart = async (options = {}, instance) => {
      const server = await startServer();
      if (instance) await recordRun(server.port, { host: LOCAL, ...instance });
      const did = [];
      const run = commands.restart.bind({
        stop: async ({ port, host }) => { did.push(['stop', port === server.port, host]); },
        serve: async (served) => { did.push(['serve', served]); return served.port; },
      });
      let error;
      const output = await jsonFrom(() => run({ explicitPort: true, port: server.port, host: LOCAL, json: true, ...options }).catch((caught) => {
        error = caught;
        process.stdout.write('{}');
      }));
      return { server, did, error, output };
    };

    it('stops, then serves on the same address', async () => {
      const { server, did, output } = await restart();
      expect(did).toEqual([['stop', true, LOCAL], ['serve', expect.objectContaining({ port: server.port, host: LOCAL })]]);
      expect(output).toMatchObject({ restartedCount: 1, results: [{ fromPort: server.port, toPort: server.port, ok: true }] });
    });

    it('takes the public URL from the environment and an old run file\'s password', async () => {
      vi.stubEnv('PICHAMBER_PUBLIC_URL', `${PUBLIC_URL}/`);
      const { did } = await restart({}, { uiPassword: 'legacy-test-pass', hasUiPassword: true });
      expect(did[1][1]).toMatchObject({ publicUrl: PUBLIC_URL, uiPassword: 'legacy-test-pass' });
      expect(did[1][1].uiPasswordVerifier).toBeUndefined();
    });

    it.each([
      ['the public URL is unusable', 'https://example.com/pichamber', undefined, usageError],
      ['a public URL has no password', PUBLIC_URL, undefined, authError],
      ['it cannot keep the password', undefined, { hasUiPassword: true }, authError],
    ])('changes nothing when %s', async (_why, publicUrl, instance, expected) => {
      vi.stubEnv('PICHAMBER_PUBLIC_URL', publicUrl);
      const { did, error, server } = await restart({}, instance);
      expect(error).toEqual(expected);
      expect([did, server.stopped()]).toEqual([[], false]);
    });
  });
});
