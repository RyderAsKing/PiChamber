import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';

import { afterEach, describe, expect, test, vi } from 'vitest';
import { WebSocketServer } from 'ws';

import { createRequestSecurityRuntime } from '../security/request-security.js';
import { createLspRuntime } from './runtime.js';

const roots = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const tick = (milliseconds = 10) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const createRoot = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pichamber-lsp-runtime-'));
  roots.push(root);
  return root;
};

const serverEntry = (overrides = {}) => ({
  id: 'typescript',
  name: 'TypeScript',
  command: 'typescript-language-server',
  args: ['--stdio'],
  extensions: { ts: 'typescript', tsx: 'typescriptreact' },
  enabled: true,
  env: {},
  ...overrides,
});

const configFor = (directory, servers = [serverEntry()]) => ({
  version: 1,
  servers,
  trustedDirectories: [directory],
});

const wsUrl = (directory, serverId = 'typescript') =>
  `/api/lsp/ws?directory=${encodeURIComponent(directory)}&server=${encodeURIComponent(serverId)}`;

// The contract does not pin the resolver signature, so accept either a
// command string or an options object whose `command` is the executable.
const resolveExecutable = (commandOrOptions) => {
  const command = typeof commandOrOptions === 'string' ? commandOrOptions : commandOrOptions?.command;
  return command === 'typescript-language-server' ? '/usr/bin/typescript-language-server' : null;
};

const createRuntime = async ({ root, config, ...overrides }) => {
  const dataDir = path.join(root, 'data');
  await mkdir(dataDir, { recursive: true });
  const server = new EventEmitter();
  const configStore = {
    read: async () => config,
    write: async () => config,
    trust: async () => config,
    untrust: async () => config,
    publicConfig: (value) => value,
  };
  const runtime = createLspRuntime({
    app: { get() {}, post() {}, put() {}, delete() {}, use() {} },
    server,
    express: { json: () => (_req, _res, next) => next?.() },
    uiAuthController: null,
    liveRevocation: null,
    isRequestOriginAllowed: async () => true,
    isCrossSiteRequest: async () => false,
    rejectWebSocketUpgrade: () => {},
    dataDir,
    buildAugmentedPath: () => '/augmented/bin',
    resolveExecutable,
    spawn: () => { throw new Error('spawn was not expected'); },
    platform: 'linux',
    configStore,
    ...overrides,
  });
  return { runtime, server, dataDir };
};

const emitUpgrade = async (server, url, { origin = 'http://127.0.0.1:3001', host = '127.0.0.1:3001' } = {}) => {
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.destroy = function destroy() { this.destroyed = true; };
  const headers = {};
  if (host) headers.host = host;
  if (origin) headers.origin = origin;
  server.emit('upgrade', { method: 'GET', url, headers }, socket, Buffer.alloc(0));
  await tick();
  return socket;
};

const createFakeChild = () => {
  const child = new EventEmitter();
  child.pid = 4242;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.killSignals = [];
  const writes = [];
  child.stdin = new Writable({
    write(chunk, _encoding, done) {
      writes.push(chunk.toString('utf8'));
      done();
    },
  });
  child.stdin.writes = writes;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = (signal) => {
    child.killed = true;
    child.killSignals.push(signal ?? 'SIGTERM');
    return true;
  };
  return child;
};

const createFakeWebSocket = () => {
  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.sent = [];
  socket.send = (data, options) => {
    socket.sent.push(data);
    socket.sendOptions = options;
    return true;
  };
  socket.close = (code, reason) => {
    socket.closedWith = { code, reason };
    socket.readyState = 3;
  };
  socket.terminate = () => {
    socket.terminated = true;
    socket.readyState = 3;
  };
  socket.ping = () => {};
  return socket;
};

describe('LSP runtime upgrade', () => {
  test('rejects a cross-site upgrade while UI auth is off', async () => {
    const root = await createRoot();
    const directory = await realpath(root);
    const upgrade = vi.spyOn(WebSocketServer.prototype, 'handleUpgrade').mockImplementation(() => {});
    const security = createRequestSecurityRuntime();
    const rejections = [];
    const { runtime, server } = await createRuntime({
      root,
      config: configFor(directory),
      isRequestOriginAllowed: security.isRequestOriginAllowed,
      isCrossSiteRequest: security.isCrossSiteRequest,
      rejectWebSocketUpgrade: (_socket, status) => rejections.push(status),
    });

    try {
      await emitUpgrade(server, wsUrl(directory), { origin: 'https://evil.example.com' });

      expect(rejections).toEqual([403]);
      expect(upgrade).not.toHaveBeenCalled();
    } finally {
      await runtime.shutdown();
    }
  });

  test('rejects an untrusted directory', async () => {
    const root = await createRoot();
    const directory = await realpath(root);
    const upgrade = vi.spyOn(WebSocketServer.prototype, 'handleUpgrade').mockImplementation(() => {});
    const rejections = [];
    const { runtime, server } = await createRuntime({
      root,
      config: { version: 1, servers: [serverEntry()], trustedDirectories: [] },
      rejectWebSocketUpgrade: (_socket, status) => rejections.push(status),
    });

    try {
      await emitUpgrade(server, wsUrl(directory));

      expect(rejections).toEqual([403]);
      expect(upgrade).not.toHaveBeenCalled();
    } finally {
      await runtime.shutdown();
    }
  });

  test('rejects unknown and disabled servers', async () => {
    const root = await createRoot();
    const directory = await realpath(root);
    const upgrade = vi.spyOn(WebSocketServer.prototype, 'handleUpgrade').mockImplementation(() => {});
    const rejections = [];
    const { runtime, server } = await createRuntime({
      root,
      config: configFor(directory, [
        serverEntry(),
        serverEntry({ id: 'disabled', name: 'Disabled', enabled: false }),
      ]),
      rejectWebSocketUpgrade: (_socket, status) => rejections.push(status),
    });

    try {
      await emitUpgrade(server, wsUrl(directory, 'unknown'));
      await emitUpgrade(server, wsUrl(directory, 'disabled'));

      expect(rejections).toEqual([404, 404]);
      expect(upgrade).not.toHaveBeenCalled();
    } finally {
      await runtime.shutdown();
    }
  });

  test('rejects a server whose executable is missing', async () => {
    const root = await createRoot();
    const directory = await realpath(root);
    const upgrade = vi.spyOn(WebSocketServer.prototype, 'handleUpgrade').mockImplementation(() => {});
    const rejections = [];
    const { runtime, server } = await createRuntime({
      root,
      config: configFor(directory, [serverEntry({ command: 'missing-language-server' })]),
      rejectWebSocketUpgrade: (_socket, status) => rejections.push(status),
    });

    try {
      await emitUpgrade(server, wsUrl(directory));

      expect(rejections).toEqual([404]);
      expect(upgrade).not.toHaveBeenCalled();
    } finally {
      await runtime.shutdown();
    }
  });

  test('relays frames between the socket and the language server child', async () => {
    const root = await createRoot();
    const directory = await realpath(root);
    const child = createFakeChild();
    const socket = createFakeWebSocket();
    const spawnCalls = [];
    vi.spyOn(WebSocketServer.prototype, 'handleUpgrade')
      .mockImplementation((_req, _socket, _head, callback) => callback(socket));
    const kills = [];
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      kills.push([pid, signal]);
      if (pid === -child.pid) queueMicrotask(() => child.emit('exit', null, signal));
      return true;
    });
    const { runtime, server } = await createRuntime({
      root,
      config: configFor(directory, [serverEntry({ env: { LSP_MODE: 'test' } })]),
      spawn: (command, args, options) => {
        spawnCalls.push({ command, args, options });
        return child;
      },
    });

    try {
      await emitUpgrade(server, wsUrl(directory));

      expect(spawnCalls).toHaveLength(1);
      const [{ command, args, options }] = spawnCalls;
      expect(command).toBe('typescript-language-server');
      expect(args).toEqual(['--stdio']);
      expect(options).toMatchObject({
        cwd: directory,
        detached: true,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      expect(options.shell).toBeUndefined();

      const requestBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { capabilities: {} },
      });
      socket.emit('message', Buffer.from(requestBody), false);
      await tick();

      expect(child.stdin.writes).toEqual([
        `Content-Length: ${Buffer.byteLength(requestBody)}\r\n\r\n${requestBody}`,
      ]);

      const responseBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { capabilities: { hoverProvider: true } },
      });
      child.stdout.write(Buffer.from(`Content-Length: ${Buffer.byteLength(responseBody)}\r\n\r\n${responseBody}`));
      await tick();

      expect(socket.sent).toHaveLength(1);
      expect(typeof socket.sent[0]).toBe('string');
      expect(socket.sent[0]).toBe(responseBody);

      socket.emit('close');
      await tick();

      expect(kills).toContainEqual([-child.pid, 'SIGTERM']);
    } finally {
      await runtime.shutdown();
    }
  });

  test('shutdown terminates children and removes the upgrade handler', async () => {
    const root = await createRoot();
    const directory = await realpath(root);
    const child = createFakeChild();
    const socket = createFakeWebSocket();
    vi.spyOn(WebSocketServer.prototype, 'handleUpgrade')
      .mockImplementation((_req, _socket, _head, callback) => callback(socket));
    const kills = [];
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      kills.push([pid, signal]);
      if (pid === -child.pid) queueMicrotask(() => child.emit('exit', null, signal));
      return true;
    });
    const { runtime, server } = await createRuntime({
      root,
      config: configFor(directory),
      spawn: () => child,
    });

    await emitUpgrade(server, wsUrl(directory));
    expect(server.listenerCount('upgrade')).toBe(1);

    await runtime.shutdown();

    expect(server.listenerCount('upgrade')).toBe(0);
    const terminated = kills.some(([pid]) => pid === -child.pid) || child.killSignals.length > 0;
    expect(terminated).toBe(true);
  });
});
