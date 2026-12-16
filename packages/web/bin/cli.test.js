import { describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createServer } from 'http';
import net from 'net';
import { spawn, spawnSync } from 'child_process';
import { pathToFileURL } from 'url';

import { isModuleCliExecution, normalizeCliEntryPath } from './cli-entry.js';
import { requestJson } from './lib/cli-http.js';
import { writeTunnelProfilesToDisk } from './lib/cli-tunnel-profiles.js';
import { inspectTunnelAttachability } from './lib/cli-lifecycle.js';
import { EXIT_CODE, TunnelCliError } from './lib/cli-errors.js';
import { resolveTargetPort } from './lib/cli-api-target.js';
import { DEFAULT_TUNNEL_PROVIDER_CAPABILITIES } from './lib/cli-tunnel-capabilities.js';
import {
  TUNNEL_PROVIDER_CLOUDFLARE,
} from '../server/lib/tunnels/types.js';
import {
  assertAuthenticatedNetworkExposure,
  commands,
  discoverPiChamberInstanceOnPort,
  discoverLifecycleInstances,
  discoverRunningInstances,
  discoverUnconfirmedRegistryInstanceOnPort,
  ensureTunnelProfilesMigrated,
  generateUiPassword,
  getInstanceFilePath,
  getPidFilePath,
  isOpenchamberCmdline,
  isOpenchamberProcessRunning,
  isPiChamberCmdline,
  parseArgs,
  resolveServeHost,
  resolveServeUiPassword,
} from './cli.js';

async function withTempPiChamberDataDir(fn) {
  const previous = process.env.PICHAMBER_DATA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-cli-test-'));
  process.env.PICHAMBER_DATA_DIR = dir;
  try {
    return await fn(dir);
  } finally {
    if (typeof previous === 'string') {
      process.env.PICHAMBER_DATA_DIR = previous;
    } else {
      delete process.env.PICHAMBER_DATA_DIR;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function createMockJsonResponse(body, ok = true) {
  return {
    ok,
    json: async () => body,
  };
}

async function captureStdout(fn) {
  const originalWrite = process.stdout.write;
  let output = '';
  process.stdout.write = (chunk, encoding, callback) => {
    output += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (typeof encoding === 'function') encoding();
    if (typeof callback === 'function') callback();
    return true;
  };
  try {
    await fn();
    return output;
  } finally {
    process.stdout.write = originalWrite;
  }
}

async function startMockPiChamberServer(options = {}) {
  const runtime = options.runtime || 'web';
  const pid = Number.isFinite(options.pid) ? options.pid : null;
  let shutdownRequested = false;
  let closed = false;
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/system/info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ runtime, pid }));
      return;
    }

    if (req.method === 'POST' && req.url === '/api/system/shutdown') {
      shutdownRequested = true;
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ ok: true }));
      try {
        server.close(() => {
          closed = true;
        });
      } catch {
        closed = true;
      }
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    port,
    get shutdownRequested() {
      return shutdownRequested;
    },
    close: async () => {
      if (closed || !server.listening) return;
      await new Promise((resolve) => {
        try {
          server.close(() => {
            closed = true;
            resolve();
          });
        } catch {
          closed = true;
          resolve();
        }
      });
    },
  };
}

async function allocateLoopbackPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForTcpPort(port, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const connected = await new Promise((resolve) => {
      const socket = net.createConnection({ port, host: '127.0.0.1' });
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => {
        socket.destroy();
        resolve(false);
      });
      socket.setTimeout(250, () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (connected) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

// Spawn a long-lived child whose argv[1] is a recognized PiChamber source
// entrypoint path so /proc-style cmdline readers can confirm identity. The
// fixture deliberately uses the same entrypoint shape as a source checkout;
// a mere `pichamber` argument is not accepted.
function writePiChamberLikeScript(name, extraCode = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pichamber-cli-fixture-${name}-`));
  const filePath = path.join(
    dir,
    'PiChamber',
    'packages',
    'web',
    name === 'hung' ? 'server' : 'bin',
    name === 'hung' ? 'index.js' : 'cli.js',
  );
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n${extraCode}`);
  fs.chmodSync(filePath, 0o755);
  return { dir, filePath };
}

let idleFixture = null;
function spawnPiChamberLikeIdleProcess() {
  if (!idleFixture) idleFixture = writePiChamberLikeScript('idle');
  const { filePath } = idleFixture;
  const child = spawn(process.execPath, [filePath, 'serve', '--idle'], { stdio: 'ignore' });
  const originalKill = child.kill.bind(child);
  child.kill = (signal) => {
    try { fs.rmSync(idleFixture?.dir, { recursive: true, force: true }); } catch { /* ignore */ }
    idleFixture = null;
    return originalKill(signal);
  };
  return child;
}

let hungFixture = null;
function spawnPiChamberLikeHungServer(port) {
  if (!hungFixture) {
    hungFixture = writePiChamberLikeScript('hung', `
      const net = require('net');
      const sockets = new Set();
      const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
      });
      server.listen(${port}, '127.0.0.1');
      setInterval(() => {}, 1000);
    `);
  } else if (hungFixture.dir) {
    // Port may differ across tests; rewrite the listen port on the existing
    // fixture. The script is a no-op until the listen line executes, so a
    // fresh spawn per port keeps the test deterministic.
    try { fs.rmSync(hungFixture.dir, { recursive: true, force: true }); } catch { /* ignore */ }
    hungFixture = writePiChamberLikeScript('hung', `
      const net = require('net');
      const sockets = new Set();
      const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
      });
      server.listen(${port}, '127.0.0.1');
      setInterval(() => {}, 1000);
    `);
  }
  const { filePath } = hungFixture;
  const child = spawn(process.execPath, [filePath, 'serve', '--hung'], { stdio: 'ignore' });
  const originalKill = child.kill.bind(child);
  child.kill = (signal) => {
    try { fs.rmSync(hungFixture?.dir, { recursive: true, force: true }); } catch { /* ignore */ }
    hungFixture = null;
    return originalKill(signal);
  };
  return child;
}

describe('cli args', () => {
  it('loads fallback tunnel provider capabilities for CLI startup', () => {
    expect(DEFAULT_TUNNEL_PROVIDER_CAPABILITIES.map((provider) => provider.provider)).toEqual([
      TUNNEL_PROVIDER_CLOUDFLARE,
    ]);
  });

  it('accepts legacy daemon flags as no-ops', () => {
    expect(parseArgs(['serve', '--daemon']).removedFlagErrors).toEqual([]);
    expect(parseArgs(['serve', '-d']).removedFlagErrors).toEqual([]);
  });

  it('parses explicit connect-url server overrides', () => {
    const parsed = parseArgs(['connect-url', '--server', 'https://pichamber.example.com', '--port', '3002']);

    expect(parsed.command).toBe('connect-url');
    expect(parsed.options.server).toBe('https://pichamber.example.com');
    expect(parsed.options.port).toBe(3002);
  });

  it('parses --public-url to its origin and rejects unusable values as usage errors', () => {
    expect(parseArgs(['serve', '--public-url', 'https://pichamber.example.com/']).options.publicUrl)
      .toBe('https://pichamber.example.com');
    expect(parseArgs(['serve', '--public-url=http://box.lan:8080']).options.publicUrl).toBe('http://box.lan:8080');
    for (const argv of [
      ['serve', '--public-url'],
      ['serve', '--public-url', 'https://example.com/pichamber'],
      ['serve', '--public-url', 'ftp://example.com'],
    ]) {
      let error = null;
      try {
        parseArgs(argv);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(TunnelCliError);
      expect(error.exitCode).toBe(EXIT_CODE.USAGE_ERROR);
    }
  });

  it('parses connect-url server-url alias', () => {
    const parsed = parseArgs(['connect-url', '--server-url=http://homebridge:3002']);

    expect(parsed.options.server).toBe('http://homebridge:3002');
  });

  it('parses connect-url --relay flag', () => {
    const parsed = parseArgs(['connect-url', '--relay', '--name', 'My laptop']);

    expect(parsed.command).toBe('connect-url');
    expect(parsed.options.relay).toBe(true);
    expect(parsed.options.name).toBe('My laptop');
  });

  it('parses connect-url api-only help', () => {
    const parsed = parseArgs(['connect-url', '--api-only', '--help']);

    expect(parsed.command).toBe('connect-url');
    expect(parsed.options.apiOnly).toBe(true);
    expect(parsed.helpRequested).toBe(true);
  });

  it('parses the pair command with tailscale flags', () => {
    const parsed = parseArgs(['pair', '--tailscale', '--qr']);

    expect(parsed.command).toBe('pair');
    expect(parsed.options.tailscale).toBe(true);
    expect(commands.pair).toBeTypeOf('function');
  });

  it('keeps connect-url as a wired alias of pair', () => {
    expect(commands['connect-url']).toBeTypeOf('function');
    expect(parseArgs(['connect-url', '--relay']).options.relay).toBe(true);
  });

  it('parses pair --tailscale --public --https-port flags', () => {
    const parsed = parseArgs(['pair', '--tailscale', '--public', '--https-port', '8443']);

    expect(parsed.command).toBe('pair');
    expect(parsed.options.tailscale).toBe(true);
    expect(parsed.options.public).toBe(true);
    expect(parsed.options.httpsPort).toBe(8443);
  });

  it('parses serve --tailscale flags', () => {
    const parsed = parseArgs(['serve', '--tailscale', '--https-port=10000']);

    expect(parsed.command).toBe('serve');
    expect(parsed.options.tailscale).toBe(true);
    expect(parsed.options.httpsPort).toBe(10000);
  });

  it('rejects invalid --https-port values', () => {
    expect(() => parseArgs(['pair', '--https-port', '3000'])).toThrow(/https-port/);
    expect(() => parseArgs(['serve', '--https-port', 'bogus'])).toThrow(/https-port/);
  });

  it('parses startup api-only option', () => {
    const parsed = parseArgs(['startup', 'enable', '--api-only', '--port', '3002']);

    expect(parsed.command).toBe('startup');
    expect(parsed.startupAction).toBe('enable');
    expect(parsed.options.apiOnly).toBe(true);
    expect(parsed.options.port).toBe(3002);
  });

  it('parses startup lan bind and port flags', () => {
    const parsed = parseArgs(['startup', 'enable', '--lan', '--port', '3002', '--ui-password', 'secret']);

    expect(parsed.command).toBe('startup');
    expect(parsed.startupAction).toBe('enable');
    expect(parsed.options.lan).toBe(true);
    expect(parsed.options.host).toBe('0.0.0.0');
    expect(parsed.options.port).toBe(3002);
    expect(parsed.options.uiPassword).toBe('secret');
  });

  it('parses tunnel auto-start server options', () => {
    const parsed = parseArgs(['tunnel', 'start', '--port', '3002', '--api-only', '--lan', '--ui-password', 'secret']);

    expect(parsed.command).toBe('tunnel');
    expect(parsed.subcommand).toBe('start');
    expect(parsed.options.port).toBe(3002);
    expect(parsed.options.apiOnly).toBe(true);
    expect(parsed.options.host).toBe('0.0.0.0');
    expect(parsed.options.uiPassword).toBe('secret');
  });

  it('maps --lan to wildcard bind host', () => {
    const parsed = parseArgs(['serve', '--lan', '--port', '3002']);

    expect(parsed.options.host).toBe('0.0.0.0');
    expect(parsed.options.lan).toBe(true);
  });

  it('tracks explicit serve commands and update confirmation flags', () => {
    expect(parseArgs(['serve']).explicitCommand).toBe(true);
    expect(parseArgs([]).explicitCommand).toBe(false);
    expect(parseArgs(['update', '--yes']).options.yes).toBe(true);
    expect(parseArgs(['update', '-y']).options.yes).toBe(true);
    expect(parseArgs(['update', '--channel', 'rc']).options.channel).toBe('rc');
    expect(() => parseArgs(['update', '--channel', 'nightly'])).toThrow(/stable or rc/);
    expect(() => parseArgs(['serve', '--channel', 'rc'])).toThrow(/only be used with pichamber update/);
    expect(parseArgs(['update', '--update-worker', '--update-job-id', 'job-id']).options).toMatchObject({
      updateWorker: true,
      updateJobId: 'job-id',
    });
  });

  it('rejects invalid log line counts instead of silently using the default', () => {
    expect(() => parseArgs(['logs', '--lines', 'not-a-number'])).toThrow(/Invalid lines value/);
    expect(() => parseArgs(['logs', '--lines', '0'])).toThrow(/Invalid lines value/);
  });

  it('supports --hostname as top-level bind alias', () => {
    const parsed = parseArgs(['serve', '--hostname', '0.0.0.0']);

    expect(parsed.options.host).toBe('0.0.0.0');
  });

  it('keeps --hostname for tunnel commands', () => {
    const parsed = parseArgs(['tunnel', 'start', '--hostname', 'app.example.com']);

    expect(parsed.options.hostname).toBe('app.example.com');
    expect(parsed.options.host).toBeUndefined();
  });
});

describe('serve command helper', () => {
  it('collects a reviewed LAN server configuration', async () => {
    const { collectInteractiveServeOptions } = await import('./lib/commands-serve.js');
    const answers = ['lan', '8080', 'generate', 'api', 'daemon', true];
    const prompts = {
      select: async () => answers.shift(),
      text: async () => answers.shift(),
      password: async () => answers.shift(),
      confirm: async () => answers.shift(),
      isCancel: () => false,
      cancel: () => {},
    };

    const result = await collectInteractiveServeOptions({ port: 3000 }, prompts);

    expect(result).toMatchObject({
      host: '0.0.0.0',
      lan: true,
      port: 8080,
      explicitPort: true,
      uiPassword: '',
      explicitUiPassword: true,
      apiOnly: true,
      foreground: false,
    });
  });

  it('detects flags that suppress interactive server setup', async () => {
    const { hasExplicitServeConfiguration } = await import('./lib/commands-serve.js');

    expect(hasExplicitServeConfiguration({ explicitPort: true })).toBe(true);
    expect(hasExplicitServeConfiguration({ foreground: true })).toBe(true);
    expect(hasExplicitServeConfiguration({ apiOnly: true })).toBe(true);
    expect(hasExplicitServeConfiguration({ port: 3000 })).toBe(false);
  });

  it('persists tailscale config for serve --tailscale with a UI password', async () => {
    const { persistTailscaleConfigForStartup } = await import('../server/lib/tailscale/service.js');
    await withTempPiChamberDataDir(async (dir) => {
      const merged = await persistTailscaleConfigForStartup({
        dataDir: dir,
        patch: { enabled: true, mode: 'private', httpsPort: 443 },
        uiPasswordConfigured: true,
      });
      expect(merged).toEqual({ enabled: true, mode: 'private', httpsPort: 443 });
      const stored = JSON.parse(fs.readFileSync(path.join(dir, 'tailscale-config.json'), 'utf8'));
      expect(stored).toEqual(merged);
    });
  });

  it('rejects persisting an enabled tailscale config without a UI password', async () => {
    const { persistTailscaleConfigForStartup } = await import('../server/lib/tailscale/service.js');
    await withTempPiChamberDataDir(async (dir) => {
      await expect(persistTailscaleConfigForStartup({
        dataDir: dir,
        patch: { enabled: true, mode: 'private', httpsPort: 443 },
        uiPasswordConfigured: false,
      })).rejects.toMatchObject({ code: 'auth_required' });
      expect(fs.existsSync(path.join(dir, 'tailscale-config.json'))).toBe(false);
    });
  });

  it('rejects serve --public without --tailscale at the gate', async () => {
    const { checkTailscaleAuthGate } = await import('../server/lib/tailscale/tailscale.js');
    // Public mode has no escape hatch: no UI password means blocked even
    // with the unauthenticated-LAN env override.
    const blocked = checkTailscaleAuthGate({
      enabled: true,
      mode: 'public',
      uiPasswordConfigured: false,
      unsafeUnauthenticatedLanAllowed: true,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.code).toBe('auth_required');
  });
});

describe('startup enable command helper', () => {
  it('collects LAN, port, and generated-password choices interactively', async () => {
    const { collectInteractiveStartupOptions } = await import('./lib/commands-startup.js');
    const answers = ['lan', '8080', 'generate', true];
    const prompts = {
      select: async () => answers.shift(),
      text: async () => answers.shift(),
      password: async () => answers.shift(),
      confirm: async () => answers.shift(),
      isCancel: () => false,
      cancel: () => {},
    };

    const result = await collectInteractiveStartupOptions({ port: 3000 }, prompts);

    expect(result).toMatchObject({
      host: '0.0.0.0',
      lan: true,
      port: 8080,
      explicitPort: true,
      uiPassword: '',
      explicitUiPassword: true,
    });
  });

  it('collects and confirms a user-entered password', async () => {
    const { collectInteractiveStartupOptions } = await import('./lib/commands-startup.js');
    const answers = ['local', '3000', 'enter', 'secret', 'secret', true];
    const prompts = {
      select: async () => answers.shift(),
      text: async () => answers.shift(),
      password: async () => answers.shift(),
      confirm: async () => answers.shift(),
      isCancel: () => false,
      cancel: () => {},
    };

    const result = await collectInteractiveStartupOptions({ port: 3000 }, prompts);

    expect(result).toMatchObject({
      port: 3000,
      uiPassword: 'secret',
      explicitUiPassword: true,
    });
    expect(result.host).toBe('127.0.0.1');
    expect(result.lan).toBe(false);
  });

  it('cancels interactive setup without returning service options', async () => {
    const { collectInteractiveStartupOptions } = await import('./lib/commands-startup.js');
    const cancelled = Symbol('cancelled');
    let cancellationMessage = '';
    const prompts = {
      select: async () => cancelled,
      text: async () => '',
      password: async () => '',
      confirm: async () => false,
      isCancel: (value) => value === cancelled,
      cancel: (message) => { cancellationMessage = message; },
    };

    await expect(collectInteractiveStartupOptions({ port: 3000 }, prompts)).resolves.toBeNull();
    expect(cancellationMessage).toBe('Startup setup cancelled.');
  });

  it('keeps flag-driven startup enable non-interactive', async () => {
    const { hasExplicitStartupConfiguration } = await import('./lib/commands-startup.js');

    expect(hasExplicitStartupConfiguration({ explicitPort: true })).toBe(true);
    expect(hasExplicitStartupConfiguration({ lan: true })).toBe(true);
    expect(hasExplicitStartupConfiguration({ explicitUiPassword: true })).toBe(true);
    expect(hasExplicitStartupConfiguration({ port: 3000 })).toBe(false);
  });

  it('rejects an unusable PICHAMBER_PUBLIC_URL in startup enable before writing anything', async () => {
    const { startupCommand } = await import('./lib/commands-startup.js');
    const previous = process.env.PICHAMBER_PUBLIC_URL;
    process.env.PICHAMBER_PUBLIC_URL = 'https://example.com/pichamber';
    try {
      for (const mode of [{ json: true }, { quiet: true }]) {
        const error = await startupCommand({ port: 3000, explicitPort: true, ...mode }, 'enable').then(() => null, (caught) => caught);
        expect(error).toBeInstanceOf(TunnelCliError);
        expect(error.exitCode).toBe(EXIT_CODE.USAGE_ERROR);
        expect(error.message).toContain('PICHAMBER_PUBLIC_URL');
      }
    } finally {
      if (typeof previous === 'string') process.env.PICHAMBER_PUBLIC_URL = previous;
      else delete process.env.PICHAMBER_PUBLIC_URL;
    }
  });

  it('stores --public-url in the startup serve command', async () => {
    const { formatStartupServeCommand } = await import('./lib/cli-startup.js');
    expect(formatStartupServeCommand({ port: 8080, publicUrl: 'https://pichamber.example.com' }))
      .toBe('pichamber serve --foreground --port 8080 --public-url https://pichamber.example.com');
  });

  it('formats stored serve flags for a local port', async () => {
    const { formatStartupServeCommand } = await import('./lib/cli-startup.js');
    expect(formatStartupServeCommand({ port: 8080 })).toBe('pichamber serve --foreground --port 8080');
  });

  it('formats lan, port, and password flags without echoing the secret', async () => {
    const { formatStartupServeCommand } = await import('./lib/cli-startup.js');
    expect(formatStartupServeCommand({
      lan: true,
      host: '0.0.0.0',
      port: 3002,
      uiPassword: 'secret',
    })).toBe('pichamber serve --foreground --port 3002 --lan --ui-password');
  });

  it('documents lan, port, and ui-password in startup help', async () => {
    const { showStartupHelp } = await import('./lib/cli-args.js');
    const lines = [];
    const original = console.log;
    console.log = (message) => {
      lines.push(String(message));
    };
    try {
      showStartupHelp();
    } finally {
      console.log = original;
    }

    const text = lines.join('\n');
    expect(text).toContain('--lan');
    expect(text).toContain('--port <port>');
    expect(text).toContain('--ui-password');
    expect(text).toContain('pichamber startup enable --lan --port 3002 --ui-password');
  });
});

describe('version command', () => {
  it('keeps JSON output strict when argument parsing fails', () => {
    const result = spawnSync(process.execPath, [new URL('./cli.js', import.meta.url).pathname, '--json', '--port'], {
      encoding: 'utf8',
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: 'error',
      error: { message: 'Missing value for --port.' },
    });
  });

  it('prints the installed package version', () => {
    const packageJson = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const result = spawnSync(process.execPath, [new URL('./cli.js', import.meta.url).pathname, 'version'], {
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(packageJson.version);
    expect(result.stderr).toBe('');
  });

  it('prints the installed package version as JSON', () => {
    const packageJson = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const result = spawnSync(process.execPath, [new URL('./cli.js', import.meta.url).pathname, 'version', '--json'], {
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'ok', version: packageJson.version });
    expect(result.stderr).toBe('');
  });

  it('rejects removed quick tunnel mode with a stable JSON code', () => {
    const result = spawnSync(process.execPath, [new URL('./cli.js', import.meta.url).pathname, 'tunnel', 'start', '--mode', 'quick', '--json'], {
      encoding: 'utf8',
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: 'error',
      error: { code: 'quick_tunnel_removed' },
    });
  });

  it('rejects removed quick tunnel mode in human output', () => {
    const result = spawnSync(process.execPath, [new URL('./cli.js', import.meta.url).pathname, 'tunnel', 'start', '--mode', 'quick', '--port', '3003'], {
      encoding: 'utf8',
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Quick tunnels were removed');
  });

  it('requires an explicit managed mode for non-interactive JSON start', () => {
    const result = spawnSync(process.execPath, [new URL('./cli.js', import.meta.url).pathname, 'tunnel', 'start', '--json'], {
      encoding: 'utf8',
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: 'error',
      error: { code: 'tunnel_mode_required' },
    });
  });
});

describe('cli API target resolution', () => {
  it('uses an explicit port without discovery', async () => {
    await expect(resolveTargetPort(
      { explicitPort: true, port: 4567 },
      {
        discoverDesktopInstance: async () => { throw new Error('should not discover desktop'); },
        discoverLifecycleInstances: async () => { throw new Error('should not discover lifecycle'); },
      },
    )).resolves.toBe(4567);
  });

  it('prefers a desktop instance when no port is explicit', async () => {
    await expect(resolveTargetPort({}, {
      discoverDesktopInstance: async () => ({ port: 4500 }),
      discoverLifecycleInstances: async () => [{ port: 3001 }],
      isServerHealthReady: async () => false,
    })).resolves.toBe(4500);
  });

  it('uses the only discovered lifecycle instance', async () => {
    await expect(resolveTargetPort({}, {
      discoverDesktopInstance: async () => null,
      discoverLifecycleInstances: async () => [{ port: 3002 }],
      isServerHealthReady: async () => false,
    })).resolves.toBe(3002);
  });

  it('uses healthy default port when discovery finds no instances', async () => {
    await expect(resolveTargetPort({}, {
      discoverDesktopInstance: async () => null,
      discoverLifecycleInstances: async () => [],
      isServerHealthReady: async (port) => port === 3000,
    })).resolves.toBe(3000);
  });

  it('fails when multiple non-default instances are running', async () => {
    await expect(resolveTargetPort({}, {
      discoverDesktopInstance: async () => null,
      discoverLifecycleInstances: async () => [{ port: 3001 }, { port: 3002 }],
      isServerHealthReady: async () => false,
    })).rejects.toThrow('Multiple PiChamber instances are running');
  });
});

describe('network-exposed auth validation', () => {
  it('allows loopback without a UI password', () => {
    expect(() => assertAuthenticatedNetworkExposure({ host: '127.0.0.1' })).not.toThrow();
    expect(() => assertAuthenticatedNetworkExposure({ host: 'localhost' })).not.toThrow();
    expect(() => assertAuthenticatedNetworkExposure({ host: '::1' })).not.toThrow();
  });

  it('requires a UI password for LAN and wildcard bind hosts', () => {
    expect(() => assertAuthenticatedNetworkExposure({ host: '0.0.0.0' })).toThrow(/refuses to bind/);
    expect(() => assertAuthenticatedNetworkExposure({ host: '192.168.1.10' })).toThrow(/refuses to bind/);
  });

  it('allows network-exposed bind hosts with a UI password', () => {
    expect(() => assertAuthenticatedNetworkExposure({ host: '0.0.0.0', uiPassword: 'secret' })).not.toThrow();
  });

  it('requires a UI password for a public URL even on a loopback bind', () => {
    const publicUrl = 'https://pichamber.example.com';
    expect(() => assertAuthenticatedNetworkExposure({ host: '127.0.0.1', publicUrl })).toThrow(/public URL/);
    expect(() => assertAuthenticatedNetworkExposure({ host: '127.0.0.1', publicUrl, uiPassword: 'secret' })).not.toThrow();
    expect(() => assertAuthenticatedNetworkExposure({ host: '127.0.0.1', publicUrl: 'http://localhost:3000' })).not.toThrow();
    const previous = process.env.PICHAMBER_ALLOW_UNAUTHENTICATED_LAN;
    process.env.PICHAMBER_ALLOW_UNAUTHENTICATED_LAN = 'true';
    try {
      expect(() => assertAuthenticatedNetworkExposure({ host: '127.0.0.1', publicUrl })).not.toThrow();
    } finally {
      if (typeof previous === 'string') process.env.PICHAMBER_ALLOW_UNAUTHENTICATED_LAN = previous;
      else delete process.env.PICHAMBER_ALLOW_UNAUTHENTICATED_LAN;
    }
  });

  it('allows explicit unsafe LAN override from process env only', () => {
    const previous = process.env.PICHAMBER_ALLOW_UNAUTHENTICATED_LAN;
    process.env.PICHAMBER_ALLOW_UNAUTHENTICATED_LAN = 'true';
    try {
      expect(() => assertAuthenticatedNetworkExposure({ host: '0.0.0.0' })).not.toThrow();
    } finally {
      if (typeof previous === 'string') {
        process.env.PICHAMBER_ALLOW_UNAUTHENTICATED_LAN = previous;
      } else {
        delete process.env.PICHAMBER_ALLOW_UNAUTHENTICATED_LAN;
      }
    }
  });
});

describe('serve UI password resolution', () => {
  it('keeps a configured password untouched', () => {
    expect(resolveServeUiPassword({ uiPassword: 'secret', explicitUiPassword: true }))
      .toEqual({ password: 'secret', generated: false });
  });

  it('generates a password for an explicit --ui-password flag without a value', () => {
    const resolved = resolveServeUiPassword({ uiPassword: '', explicitUiPassword: true });
    expect(resolved.generated).toBe(true);
    expect(typeof resolved.password).toBe('string');
    expect(resolved.password.length).toBe(16);
  });

  it('does not generate a password when the flag is absent', () => {
    expect(resolveServeUiPassword({ uiPassword: undefined, explicitUiPassword: false }))
      .toEqual({ password: undefined, generated: false });
  });

  it('generates passwords from an ambiguity-free charset', () => {
    const resolved = resolveServeUiPassword({ uiPassword: '', explicitUiPassword: true });
    expect(resolved.password).toMatch(/^[A-HJ-NP-Za-km-z2-9]{16}$/);
    expect(resolved.password).not.toMatch(/[0O1Il]/);
  });

  it('generates distinct passwords on repeated calls', () => {
    const a = generateUiPassword();
    const b = generateUiPassword();
    expect(a).not.toBe(b);
  });

  it('parses --ui-password without a value as explicit but empty', () => {
    const parsed = parseArgs(['serve', '--ui-password']);
    expect(parsed.options.explicitUiPassword).toBe(true);
    expect(parsed.options.uiPassword).toBe('');
  });
});

describe('serve host resolution', () => {
  it('uses PICHAMBER_HOST when --host is not provided', () => {
    const previous = process.env.PICHAMBER_HOST;
    process.env.PICHAMBER_HOST = '192.0.2.20';
    try {
      expect(resolveServeHost(undefined)).toBe('192.0.2.20');
    } finally {
      if (typeof previous === 'string') {
        process.env.PICHAMBER_HOST = previous;
      } else {
        delete process.env.PICHAMBER_HOST;
      }
    }
  });

  it('prefers explicit --host over PICHAMBER_HOST', () => {
    const previous = process.env.PICHAMBER_HOST;
    process.env.PICHAMBER_HOST = '192.0.2.20';
    try {
      expect(resolveServeHost('192.0.2.21')).toBe('192.0.2.21');
    } finally {
      if (typeof previous === 'string') {
        process.env.PICHAMBER_HOST = previous;
      } else {
        delete process.env.PICHAMBER_HOST;
      }
    }
  });
});

describe('compatibility exports', () => {
  it('allows tunnel profile migration before command options are initialized', async () => {
    await withTempPiChamberDataDir(async () => {
      const store = ensureTunnelProfilesMigrated();

      expect(store).toEqual({ version: 1, profiles: [] });
    });
  });

  it('includes cloudflare in fallback tunnel providers when no server is reachable', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = await allocateLoopbackPort();
      const output = await captureStdout(async () => {
        await commands.tunnel({ json: true, explicitPort: true, port }, 'providers');
      });

      const body = JSON.parse(output);
      expect(body.source).toBe('fallback');
      expect(body.providers.map((entry) => entry.provider)).toContain('cloudflare');
    });
  });

  it('supports cloudflare managed-remote dry-run with an explicit port', async () => {
    await withTempPiChamberDataDir(async () => {
      const output = await captureStdout(async () => {
        await commands.tunnel({
          json: true,
          dryRun: true,
          explicitPort: true,
          port: 3003,
          provider: 'cloudflare',
          mode: 'managed-remote',
          hostname: 'tunnel.example.com',
          token: 'test-token',
        }, 'start');
      });

      const body = JSON.parse(output);
      expect(body).toEqual(expect.objectContaining({
        ok: true,
        dryRun: true,
        provider: 'cloudflare',
        mode: 'managed-remote',
      }));
    });
  });

  it('rejects quick mode with a stable removal code', async () => {
    await withTempPiChamberDataDir(async () => {
      await expect(commands.tunnel({
        json: true,
        explicitPort: true,
        port: 3003,
        provider: 'cloudflare',
        mode: 'quick',
      }, 'start')).rejects.toMatchObject({ code: 'quick_tunnel_removed' });
    });
  });

  it('rejects quick mode from a stored profile with the same removal code', async () => {
    await withTempPiChamberDataDir(async () => {
      writeTunnelProfilesToDisk({
        version: 1,
        profiles: [{
          id: 'legacy-quick-id',
          name: 'legacy-quick',
          provider: 'cloudflare',
          mode: 'quick',
          hostname: 'old.example.com',
          token: 'old-token',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }],
      });
      await expect(commands.tunnel({
        json: true,
        explicitPort: true,
        port: 3003,
        profile: 'legacy-quick',
      }, 'start')).rejects.toMatchObject({ code: 'quick_tunnel_removed' });
    });
  });

  it('requires an explicit managed mode for non-interactive start', async () => {
    await withTempPiChamberDataDir(async () => {
      await expect(commands.tunnel({
        json: true,
        explicitPort: true,
        port: 3003,
        provider: 'cloudflare',
      }, 'start')).rejects.toMatchObject({ code: 'tunnel_mode_required' });
    });
  });
});

describe('CLI HTTP helpers', () => {
  it('retries UI-authenticated API requests with the stored instance password', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = 45678;
      fs.writeFileSync(await getInstanceFilePath(port), JSON.stringify({ port, uiPassword: 'secret' }, null, 2));
      const originalFetch = globalThis.fetch;
      const calls = [];
      globalThis.fetch = async (url, options = {}) => {
        calls.push({ url: String(url), options });
        if (String(url).endsWith('/auth/session')) {
          expect(JSON.parse(options.body)).toEqual({ password: 'secret' });
          return {
            ok: true,
            headers: { get: (name) => name.toLowerCase() === 'set-cookie' ? 'oc_ui_session=session-token; Path=/; HttpOnly' : null },
            json: async () => ({ authenticated: true }),
          };
        }
        if (options.headers?.Cookie === 'oc_ui_session=session-token') {
          return createMockJsonResponse({ ok: true });
        }
        return {
          ok: false,
          status: 401,
          json: async () => ({ error: 'UI authentication required', locked: true }),
        };
      };

      try {
        const { response, body } = await requestJson(port, '/api/pichamber/tunnel/start', {
          method: 'POST',
          body: JSON.stringify({ provider: 'cloudflare', mode: 'managed-remote', token: 'test-token', hostname: 'tunnel.example.com' }),
        });

        expect(response.ok).toBe(true);
        expect(body).toEqual({ ok: true });
        expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
          '/api/pichamber/tunnel/start',
          '/auth/session',
          '/api/pichamber/tunnel/start',
        ]);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

});

describe('cli entry detection', () => {
  const modulePath = '/tmp/pichamber/bin/cli.js';
  const moduleUrl = pathToFileURL(modulePath).href;

  it('resolves symlinked entry paths before comparing', () => {
    const symlinkPath = '/usr/local/bin/pichamber';
    const realpath = (filePath) => {
      if (filePath === path.resolve(symlinkPath)) {
        return modulePath;
      }
      return filePath;
    };

    expect(isModuleCliExecution(symlinkPath, moduleUrl, realpath)).toBe(true);
  });

  it('falls back to resolved paths when realpath fails', () => {
    const realpath = () => {
      throw new Error('realpath unavailable');
    };

    expect(isModuleCliExecution(modulePath, moduleUrl, realpath)).toBe(true);
  });

  it('returns false for non-matching entry path', () => {
    expect(isModuleCliExecution('/tmp/other-cli.js', moduleUrl)).toBe(false);
  });

  it('returns false for empty entry path', () => {
    expect(isModuleCliExecution('', moduleUrl)).toBe(false);
  });

  it('returns false when module url is not provided', () => {
    expect(isModuleCliExecution(modulePath)).toBe(false);
  });

  it('accepts wrapper binary name fallback when requested', () => {
    const wrapperPath = '/home/user/.local/bin/pichamber';
    expect(isModuleCliExecution(wrapperPath, moduleUrl, undefined, 'pichamber')).toBe(true);
  });

  it('normalizes direct paths when realpath fails', () => {
    const unresolvedPath = './packages/web/bin/cli.js';
    const realpath = () => {
      throw new Error('no symlink resolution');
    };

    expect(normalizeCliEntryPath(unresolvedPath, realpath)).toBe(path.resolve(unresolvedPath));
  });
});

describe('isPiChamberCmdline (and legacy isOpenchamberCmdline alias)', () => {
  it('accepts PiChamber package entrypoints (Unix + Windows paths)', () => {
    expect(isPiChamberCmdline('node /usr/local/lib/node_modules/@pi-chamber/web/bin/cli.js serve')).toBe(true);
    expect(isPiChamberCmdline('node /usr/local/lib/node_modules/@pi-chamber/web/server/index.js --port 9090')).toBe(true);
    // Quoted Windows path with spaces in the install location.
    expect(isPiChamberCmdline('"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@pi-chamber\\web\\server\\index.js" --port 9090')).toBe(true);
    // Direct executable invocation on unix / windows must occupy argv[0].
    expect(isPiChamberCmdline('/usr/local/bin/pichamber serve --port 3000')).toBe(true);
    expect(isPiChamberCmdline('C:\\Users\\u\\AppData\\Roaming\\npm\\pichamber.cmd serve')).toBe(true);
  });

  it('accepts PiChamber source-checkout entrypoints', () => {
    expect(isPiChamberCmdline('bun /home/u/projects/PiChamber/packages/web/bin/cli.js serve')).toBe(true);
    expect(isPiChamberCmdline('node /home/u/projects/PiChamber/packages/web/server/index.js --port 3001')).toBe(true);
  });

  it('rejects recycled and unrelated processes (issue #1721)', () => {
    expect(isPiChamberCmdline('node /home/herjarsa/npm-global/bin/agentmemory')).toBe(false);
    expect(isPiChamberCmdline('node /usr/lib/node_modules/npm/bin/npm-cli.js install')).toBe(false);
    expect(isPiChamberCmdline('vi /tmp/pichamber-notes.md')).toBe(false);
    expect(isPiChamberCmdline('ssh pichamber@example.com')).toBe(false);
    expect(isPiChamberCmdline('node /home/u/.npm-global/lib/node_modules/some-pichamber-helper/index.js')).toBe(false);
    expect(isPiChamberCmdline('/bin/sh -c "echo pichamber"')).toBe(false);
    expect(isPiChamberCmdline('node /tmp/unrelated.js pichamber')).toBe(false);
    expect(isPiChamberCmdline('python task.py --label pichamber')).toBe(false);
    expect(isPiChamberCmdline('node /usr/local/bin/pichamber.cmd serve')).toBe(false);
    expect(isPiChamberCmdline('node ./cli.js serve')).toBe(false);
    expect(isPiChamberCmdline('node ./server/index.js')).toBe(false);
    expect(isPiChamberCmdline('')).toBe(false);
    expect(isPiChamberCmdline(null)).toBe(false);
  });

  it('no longer accepts legacy openchamber-checkout package paths', () => {
    expect(isPiChamberCmdline('bun /home/u/projects/openchamber/packages/web/server/index.js --port 3001')).toBe(false);
    expect(isPiChamberCmdline('node /home/u/.npm-global/lib/node_modules/openchamber/server/index.js')).toBe(false);
  });

  it('keeps the legacy alias compatible with current PiChamber callers', () => {
    expect(isOpenchamberCmdline('node /usr/local/lib/node_modules/@pi-chamber/web/bin/cli.js serve')).toBe(true);
    expect(isOpenchamberCmdline('node /home/herjarsa/npm-global/bin/agentmemory')).toBe(false);
  });
});

describe('isOpenchamberProcessRunning', () => {
  it('returns false for a dead PID', () => {
    expect(isOpenchamberProcessRunning(2147483646)).toBe(false);
  });

  // Identity verification is available on Linux (/proc) and macOS (ps); on those
  // platforms a live but unrelated process (a recycled stale PID) must read as
  // not-running so it can't trip the "already running" guard (issue #1721).
  it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
    'returns false for a live non-PiChamber PID',
    async () => {
      const child = spawn('sleep', ['30'], { stdio: 'ignore' });
      try {
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(isOpenchamberProcessRunning(child.pid)).toBe(false);
      } finally {
        child.kill('SIGKILL');
      }
    }
  );
});

describe('lifecycle instance discovery', () => {
  it('does not attribute a desktop runtime response to a different explicit port', async () => {
    await withTempPiChamberDataDir(async (dir) => {
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ desktopLocalPort: 57123 }, null, 2));

      const instance = await discoverPiChamberInstanceOnPort(3003, {
        fetchImpl: async () => createMockJsonResponse({ runtime: 'desktop', pid: 934 }),
      });

      expect(instance).toBeNull();
    });
  });

  it('attributes a desktop runtime response to its configured desktop port', async () => {
    await withTempPiChamberDataDir(async (dir) => {
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ desktopLocalPort: 57123 }, null, 2));

      const instance = await discoverPiChamberInstanceOnPort(57123, {
        fetchImpl: async () => createMockJsonResponse({ runtime: 'desktop', pid: 934 }),
      });

      expect(instance).toEqual(expect.objectContaining({
        port: 57123,
        pid: 934,
        runtime: 'desktop',
      }));
    });
  });

  it('does not mark tunnel attachability as desktop for a different explicit port', async () => {
    await withTempPiChamberDataDir(async (dir) => {
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ desktopLocalPort: 57123 }, null, 2));
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => createMockJsonResponse({ runtime: 'desktop', pid: 934 });
      try {
        const attachability = await inspectTunnelAttachability(3004, { requireHealthy: false });

        expect(attachability.reason).not.toBe('desktop');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  it('keeps pid and instance files when live port probe confirms a cmdline mismatch', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = 45123;
      const pid = 12345;
      const pidFile = await getPidFilePath(port);
      const instanceFile = await getInstanceFilePath(port);
      fs.writeFileSync(pidFile, String(pid));
      fs.writeFileSync(instanceFile, JSON.stringify({ port, launchMode: 'daemon', startedAt: 123 }, null, 2));

      const instances = await discoverRunningInstances({
        fetchImpl: async () => createMockJsonResponse({ runtime: 'web', pid }),
        getOpenchamberProcessState: () => 'mismatched',
      });

      expect(instances).toEqual([
        expect.objectContaining({ port, pid, runtime: 'web', source: 'registry+probe' }),
      ]);
      expect(fs.existsSync(pidFile)).toBe(true);
      expect(fs.existsSync(instanceFile)).toBe(true);
    });
  });

  it('removes stale pid and instance files when a cmdline mismatch is not confirmed by live probe', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = 45124;
      const pid = 12346;
      const pidFile = await getPidFilePath(port);
      const instanceFile = await getInstanceFilePath(port);
      fs.writeFileSync(pidFile, String(pid));
      fs.writeFileSync(instanceFile, JSON.stringify({ port, launchMode: 'daemon' }, null, 2));

      const instances = await discoverRunningInstances({
        fetchImpl: async () => createMockJsonResponse(null, false),
        getOpenchamberProcessState: () => 'mismatched',
      });

      expect(instances).toEqual([]);
      expect(fs.existsSync(pidFile)).toBe(false);
      expect(fs.existsSync(instanceFile)).toBe(false);
    });
  });

  it('preserves matched pid and instance files when the recorded port probe is inconclusive', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = 45126;
      const pid = 12347;
      const pidFile = await getPidFilePath(port);
      const instanceFile = await getInstanceFilePath(port);
      fs.writeFileSync(pidFile, String(pid));
      fs.writeFileSync(instanceFile, JSON.stringify({ port, launchMode: 'daemon' }, null, 2));

      const instances = await discoverRunningInstances({
        fetchImpl: async () => createMockJsonResponse(null, false),
        getOpenchamberProcessState: () => 'matched',
      });

      expect(instances).toEqual([]);
      expect(fs.existsSync(pidFile)).toBe(true);
      expect(fs.existsSync(instanceFile)).toBe(true);
    });
  });

  it('preserves unknown-identity pid and instance files when the recorded port probe is inconclusive', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = 45129;
      const pid = 12350;
      const pidFile = await getPidFilePath(port);
      const instanceFile = await getInstanceFilePath(port);
      fs.writeFileSync(pidFile, String(pid));
      fs.writeFileSync(instanceFile, JSON.stringify({ port, launchMode: 'daemon' }, null, 2));

      const instances = await discoverRunningInstances({
        fetchImpl: async () => createMockJsonResponse(null, false),
        getOpenchamberProcessState: () => 'unknown',
      });

      expect(instances).toEqual([]);
      expect(fs.existsSync(pidFile)).toBe(true);
      expect(fs.existsSync(instanceFile)).toBe(true);
    });
  });

  it('uses the live system-info pid instead of a stale PiChamber-looking pid-file pid', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = 45127;
      const stalePid = 12348;
      const livePid = 54321;
      const pidFile = await getPidFilePath(port);
      const instanceFile = await getInstanceFilePath(port);
      fs.writeFileSync(pidFile, String(stalePid));
      fs.writeFileSync(instanceFile, JSON.stringify({ port, launchMode: 'daemon' }, null, 2));

      const instances = await discoverRunningInstances({
        fetchImpl: async () => createMockJsonResponse({ runtime: 'web', pid: livePid }),
        getOpenchamberProcessState: () => 'matched',
      });

      expect(instances).toEqual([
        expect.objectContaining({ port, pid: livePid, runtime: 'web', source: 'registry+probe' }),
      ]);
    });
  });

  it('uses the explicit host when probing a pid-file entry without a stored host', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = 45128;
      const pid = 12349;
      const host = '192.0.2.10';
      const urls = [];
      fs.writeFileSync(await getPidFilePath(port), String(pid));
      fs.writeFileSync(await getInstanceFilePath(port), JSON.stringify({ port, launchMode: 'daemon' }, null, 2));

      const instances = await discoverLifecycleInstances(
        { explicitPort: true, port, host },
        {
          fetchImpl: async (url) => {
            urls.push(String(url));
            return createMockJsonResponse({ runtime: 'web', pid });
          },
          getOpenchamberProcessState: () => 'matched',
        },
      );

      expect(instances).toEqual([
        expect.objectContaining({ port, pid, runtime: 'web', source: 'registry+probe' }),
      ]);
      expect(new URL(urls[0]).hostname).toBe(host);
    });
  });

  it('tries loopback before treating an explicit-host pid-file probe as inconclusive', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = 45130;
      const pid = 12351;
      const host = '192.0.2.11';
      const urls = [];
      fs.writeFileSync(await getPidFilePath(port), String(pid));
      fs.writeFileSync(await getInstanceFilePath(port), JSON.stringify({ port, launchMode: 'daemon' }, null, 2));

      const instances = await discoverLifecycleInstances(
        { explicitPort: true, port, host },
        {
          fetchImpl: async (url) => {
            urls.push(String(url));
            return new URL(String(url)).hostname === '127.0.0.1'
              ? createMockJsonResponse({ runtime: 'web', pid })
              : createMockJsonResponse(null, false);
          },
          getOpenchamberProcessState: () => 'matched',
        },
      );

      expect(urls.map((url) => new URL(url).hostname)).toContain(host);
      expect(urls.map((url) => new URL(url).hostname)).toContain('127.0.0.1');
      expect(instances).toEqual([
        expect.objectContaining({ port, pid, runtime: 'web', source: 'registry+probe' }),
      ]);
    });
  });

  it('does not accept a fallback loopback probe with a different pid for a concrete host registry', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = 45131;
      const pid = 12352;
      const otherPid = 54322;
      const host = '192.0.2.12';
      const pidFile = await getPidFilePath(port);
      const instanceFile = await getInstanceFilePath(port);
      fs.writeFileSync(pidFile, String(pid));
      fs.writeFileSync(instanceFile, JSON.stringify({ port, host, launchMode: 'daemon' }, null, 2));

      const instances = await discoverLifecycleInstances(
        { explicitPort: true, port, host },
        {
          fetchImpl: async (url) => {
            return new URL(String(url)).hostname === '127.0.0.1'
              ? createMockJsonResponse({ runtime: 'web', pid: otherPid })
              : createMockJsonResponse(null, false);
          },
          getOpenchamberProcessState: () => 'matched',
        },
      );

      expect(instances).toEqual([]);
      expect(fs.existsSync(pidFile)).toBe(true);
      expect(fs.existsSync(instanceFile)).toBe(true);
    });
  });

  it('discovers an explicit live PiChamber port without a pid-file registry entry', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = 45125;
      const instances = await discoverLifecycleInstances(
        { explicitPort: true, port },
        { fetchImpl: async () => createMockJsonResponse({ runtime: 'web', pid: null }) },
      );

      expect(instances).toEqual([
        expect.objectContaining({ port, pid: null, runtime: 'web', source: 'probe' }),
      ]);
    });
  });

  it('cleans a matched pid-file entry without stopping it when the recorded port is free', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = await allocateLoopbackPort();
      const child = spawnPiChamberLikeIdleProcess();
      const pidFile = await getPidFilePath(port);
      const instanceFile = await getInstanceFilePath(port);
      try {
        await new Promise((resolve) => setTimeout(resolve, 150));
        fs.writeFileSync(pidFile, String(child.pid));
        fs.writeFileSync(instanceFile, JSON.stringify({ port, host: '127.0.0.1', launchMode: 'daemon' }, null, 2));

        const instance = await discoverUnconfirmedRegistryInstanceOnPort(port, { host: '127.0.0.1' });

        expect(instance).toBeNull();
        expect(fs.existsSync(pidFile)).toBe(false);
        expect(fs.existsSync(instanceFile)).toBe(false);
        expect(child.exitCode).toBeNull();
      } finally {
        child.kill('SIGKILL');
      }
    });
  });
});

describe('lifecycle commands with unmanaged explicit ports', () => {
  it('serve refuses to start on a live PiChamber port without requiring pid files', async () => {
    await withTempPiChamberDataDir(async () => {
      const server = await startMockPiChamberServer();
      try {
        await expect(commands.serve({ explicitPort: true, port: server.port, quiet: true })).rejects.toThrow(
          /already running on port/
        );
      } finally {
        await server.close();
      }
    });
  });

  it('status --port reports a live unmanaged server when the registry is empty', async () => {
    await withTempPiChamberDataDir(async () => {
      const server = await startMockPiChamberServer();
      try {
        const output = await captureStdout(() => commands.status({ explicitPort: true, port: server.port, json: true }));
        const payload = JSON.parse(output);
        expect(payload.state).toBe('running');
        expect(payload.runningCount).toBe(1);
        expect(payload.instances).toEqual([
          expect.objectContaining({ runtime: 'unmanaged', port: server.port, pid: null }),
        ]);
      } finally {
        await server.close();
      }
    });
  });

  it('stop --port reaches unmanaged shutdown when the registry is empty', async () => {
    await withTempPiChamberDataDir(async () => {
      const server = await startMockPiChamberServer();
      try {
        await commands.stop({ explicitPort: true, port: server.port, quiet: true, suppressQuietOutput: true });
        expect(server.shutdownRequested).toBe(true);
      } finally {
        await server.close();
      }
    });
  });

  it('stop --port can recover a matched pid-file instance whose HTTP endpoint is unresponsive', async () => {
    await withTempPiChamberDataDir(async () => {
      const port = await allocateLoopbackPort();
      const child = spawnPiChamberLikeHungServer(port);
      const pidFile = await getPidFilePath(port);
      const instanceFile = await getInstanceFilePath(port);
      try {
        expect(await waitForTcpPort(port)).toBe(true);
        fs.writeFileSync(pidFile, String(child.pid));
        fs.writeFileSync(instanceFile, JSON.stringify({ port, host: '127.0.0.1', launchMode: 'daemon' }, null, 2));

        await commands.stop({ explicitPort: true, port, host: '127.0.0.1', quiet: true, suppressQuietOutput: true });

        expect(fs.existsSync(pidFile)).toBe(false);
        expect(fs.existsSync(instanceFile)).toBe(false);
        expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      } finally {
        child.kill('SIGKILL');
      }
    });
  });

  it('plain stop ignores a stale CLI registry entry that resolves to desktop runtime', async () => {
    await withTempPiChamberDataDir(async () => {
      const server = await startMockPiChamberServer({ runtime: 'desktop' });
      const child = spawn('sleep', ['30'], { stdio: 'ignore' });
      const pidFile = await getPidFilePath(server.port);
      const instanceFile = await getInstanceFilePath(server.port);
      try {
        await new Promise((resolve) => setTimeout(resolve, 150));
        fs.writeFileSync(pidFile, String(child.pid));
        fs.writeFileSync(instanceFile, JSON.stringify({ port: server.port, launchMode: 'daemon' }, null, 2));

        await commands.stop({ quiet: true, suppressQuietOutput: true });

        expect(server.shutdownRequested).toBe(false);
        expect(fs.existsSync(pidFile)).toBe(false);
        expect(fs.existsSync(instanceFile)).toBe(false);
      } finally {
        child.kill('SIGKILL');
        await server.close();
      }
    });
  });

  it('restart --port restarts a live unmanaged server through the shared explicit-port discovery path', async () => {
    await withTempPiChamberDataDir(async () => {
      const server = await startMockPiChamberServer();
      const calls = [];
      const host = '127.0.0.1';
      try {
        const output = await captureStdout(() => commands.restart.call({
          stop: async (options) => {
            calls.push(['stop', options.port, options.host]);
          },
          serve: async (options) => {
            calls.push(['serve', options.port, options.host]);
            return options.port;
          },
        }, { explicitPort: true, port: server.port, host, json: true }));

        const payload = JSON.parse(output);
        expect(calls).toEqual([
          ['stop', server.port, host],
          ['serve', server.port, host],
        ]);
        expect(payload.restartedCount).toBe(1);
        expect(payload.results).toEqual([
          expect.objectContaining({ fromPort: server.port, toPort: server.port, ok: true }),
        ]);
      } finally {
        await server.close();
      }
    });
  });

  const withRestartPublicUrlEnv = async (value, run) => {
    const previous = process.env.PICHAMBER_PUBLIC_URL;
    process.env.PICHAMBER_PUBLIC_URL = value;
    try {
      await run();
    } finally {
      if (typeof previous === 'string') process.env.PICHAMBER_PUBLIC_URL = previous;
      else delete process.env.PICHAMBER_PUBLIC_URL;
    }
  };

  it('restart rejects an unusable PICHAMBER_PUBLIC_URL before stopping the server', async () => {
    await withTempPiChamberDataDir(async () => {
      const server = await startMockPiChamberServer();
      const calls = [];
      try {
        await withRestartPublicUrlEnv('https://example.com/pichamber', async () => {
          const error = await commands.restart.call({
            stop: async () => { calls.push('stop'); },
            serve: async (options) => { calls.push('serve'); return options.port; },
          }, { explicitPort: true, port: server.port, host: '127.0.0.1', json: true }).catch((caught) => caught);
          expect(error).toBeInstanceOf(TunnelCliError);
          expect(error.exitCode).toBe(EXIT_CODE.USAGE_ERROR);
        });
        expect(calls).toEqual([]);
      } finally {
        await server.close();
      }
    });
  });

  it('restart passes PICHAMBER_PUBLIC_URL to the new server when none is stored', async () => {
    await withTempPiChamberDataDir(async () => {
      const server = await startMockPiChamberServer();
      const served = [];
      try {
        await withRestartPublicUrlEnv('https://pichamber.example.com/', async () => {
          await captureStdout(() => commands.restart.call({
            stop: async () => {},
            serve: async (options) => { served.push(options.publicUrl); return options.port; },
          }, { explicitPort: true, port: server.port, host: '127.0.0.1', uiPassword: 'test-only', json: true }));
        });
        expect(served).toEqual(['https://pichamber.example.com']);
      } finally {
        await server.close();
      }
    });
  });

  it('restart fails closed before stopping a protected server whose run file has no password verifier', async () => {
    await withTempPiChamberDataDir(async () => {
      const server = await startMockPiChamberServer();
      const calls = [];
      const previousEnvPassword = process.env.PICHAMBER_UI_PASSWORD;
      delete process.env.PICHAMBER_UI_PASSWORD;
      try {
        fs.writeFileSync(await getInstanceFilePath(server.port), JSON.stringify({ port: server.port, host: '127.0.0.1', launchMode: 'daemon', hasUiPassword: true }));
        const error = await commands.restart.call({
          stop: async () => { calls.push('stop'); },
          serve: async (options) => { calls.push('serve'); return options.port; },
        }, { explicitPort: true, port: server.port, host: '127.0.0.1', json: true }).catch((caught) => caught);
        expect(error).toBeInstanceOf(TunnelCliError);
        expect(error.exitCode).toBe(EXIT_CODE.AUTH_CONFIG_ERROR);
        expect(error.message).toMatch(/password-protected/);
        expect(calls).toEqual([]);
        expect(server.shutdownRequested).toBe(false);
      } finally {
        if (previousEnvPassword !== undefined) process.env.PICHAMBER_UI_PASSWORD = previousEnvPassword;
        await server.close();
      }
    });
  });

  it('restart relaunches a legacy run file once with its stored password', async () => {
    await withTempPiChamberDataDir(async () => {
      const server = await startMockPiChamberServer();
      const served = [];
      try {
        fs.writeFileSync(await getInstanceFilePath(server.port), JSON.stringify({ port: server.port, host: '127.0.0.1', launchMode: 'daemon', uiPassword: 'legacy-test-pass', hasUiPassword: true }));
        await captureStdout(() => commands.restart.call({
          stop: async () => {},
          serve: async (options) => { served.push(options); return options.port; },
        }, { explicitPort: true, port: server.port, host: '127.0.0.1', json: true }));
        expect(served).toHaveLength(1);
        expect(served[0].uiPassword).toBe('legacy-test-pass');
        expect(served[0].uiPasswordVerifier).toBeUndefined();
      } finally {
        await server.close();
      }
    });
  });

  it('restart refuses a public URL without a UI password before stopping the server', async () => {
    await withTempPiChamberDataDir(async () => {
      const server = await startMockPiChamberServer();
      const calls = [];
      try {
        await withRestartPublicUrlEnv('https://pichamber.example.com', async () => {
          const error = await commands.restart.call({
            stop: async () => { calls.push('stop'); },
            serve: async (options) => { calls.push('serve'); return options.port; },
          }, { explicitPort: true, port: server.port, host: '127.0.0.1', json: true }).catch((caught) => caught);
          expect(error).toBeInstanceOf(TunnelCliError);
          expect(error.exitCode).toBe(EXIT_CODE.AUTH_CONFIG_ERROR);
        });
        expect(calls).toEqual([]);
      } finally {
        await server.close();
      }
    });
  });
});
