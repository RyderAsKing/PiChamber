import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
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
  vi.unstubAllEnvs();
  vi.useRealTimers();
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

const createAppMock = () => {
  const routes = new Map();
  const record = (method) => (routePath, ...handlers) => {
    routes.set(`${method} ${routePath}`, handlers);
  };
  const app = {
    get: record('GET'),
    post: record('POST'),
    put: record('PUT'),
    delete: record('DELETE'),
    use() {},
  };
  return { app, routes };
};

const callRoute = async (routes, method, routePath, { query = {}, body } = {}) => {
  const handlers = routes.get(`${method} ${routePath}`);
  if (!handlers) throw new Error(`Route not registered: ${method} ${routePath}`);
  const req = { query, body };
  const res = {
    statusCode: 200,
    payload: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
  };
  let index = 0;
  const next = async () => {
    const handler = handlers[index++];
    if (!handler) return;
    await handler(req, res, next);
  };
  await next();
  return res;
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
  child.unref = () => {};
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

const WINDOWS_APPS = 'C:\\Users\\Ada\\AppData\\Local\\Microsoft\\WindowsApps';
const WINDOWS_NORMALIZED_PATH = `C:\\Tools;C:\\More;${WINDOWS_APPS}`;
const PRIVATE_ENV_KEYS = new Set(['ELECTRON_RUN_AS_NODE', 'NODE_CHANNEL_FD', 'BASH_ENV', 'ENV']);
const windowsAugmentedPath = () => ' C:\\Tools ; C:\\More ;; c:\\tools ';

const stubWindowsSearchEnv = () => {
  vi.stubEnv('Path', 'C:\\Stale\\bin');
  vi.stubEnv('PATH', 'C:\\Legacy\\bin');
  vi.stubEnv('LOCALAPPDATA', 'C:\\Users\\Ada\\AppData\\Local');
};

const isTaskkillCommand = (command) => /(?:^|[\\/])taskkill(?:\.exe)?$/i.test(String(command ?? ''));

const createSpawnRecorder = () => {
  const child = createFakeChild();
  const calls = [];
  const taskkillChildren = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    if (!isTaskkillCommand(command)) return child;
    const taskkillChild = createFakeChild();
    taskkillChild.pid = 9000 + taskkillChildren.length;
    taskkillChildren.push(taskkillChild);
    return taskkillChild;
  };
  return {
    child,
    spawn,
    calls,
    taskkillChildren,
    languageCalls: () => calls.filter(({ command }) => !isTaskkillCommand(command)),
    taskkillCalls: () => calls.filter(({ command }) => isTaskkillCommand(command)),
  };
};

const expectTaskkill = (call, pid, { force = false } = {}) => {
  expect(call).toBeDefined();
  expect(isTaskkillCommand(call.command)).toBe(true);
  expect(call.args).toEqual(force
    ? ['/pid', String(pid), '/t', '/f']
    : ['/pid', String(pid), '/t']);
  expect(call.options).toMatchObject({ stdio: 'ignore', windowsHide: true });
};

const connectSocket = async ({
  root,
  config,
  resolveExecutable = () => 'C:\\Tools\\fake-lsp.exe',
  spawn,
  buildAugmentedPath = () => 'C:\\Augmented\\bin',
  ...overrides
}) => {
  const directory = await realpath(root);
  const socket = createFakeWebSocket();
  vi.spyOn(WebSocketServer.prototype, 'handleUpgrade')
    .mockImplementation((_req, _socket, _head, callback) => callback(socket));
  const { runtime, server } = await createRuntime({
    root,
    config: typeof config === 'function' ? config(directory) : config ?? configFor(directory),
    platform: 'win32',
    resolveExecutable,
    spawn,
    buildAugmentedPath,
    ...overrides,
  });
  await emitUpgrade(server, wsUrl(directory));
  return { runtime, server, directory, socket };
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

describe('LSP runtime on Windows', () => {
  test.each([
    {
      name: 'a .cmd shim through cmd.exe with quoted arguments',
      resolved: 'C:\\Tools\\fake-lsp.cmd',
      args: ['--stdio', '--root', 'C:\\My Tools\\project'],
      comspec: undefined,
      expectedCommand: 'cmd.exe',
      expectedArgs: ['/d', '/s', '/c', '""C:\\Tools\\fake-lsp.cmd" "--stdio" "--root" "C:\\My Tools\\project""'],
      verbatim: true,
    },
    {
      name: 'a .bat shim through the configured ComSpec',
      resolved: 'C:\\Custom\\fake-lsp.bat',
      args: ['--stdio'],
      comspec: 'C:\\Windows\\System32\\cmd.exe',
      expectedCommand: 'C:\\Windows\\System32\\cmd.exe',
      expectedArgs: ['/d', '/s', '/c', '""C:\\Custom\\fake-lsp.bat" "--stdio""'],
      verbatim: true,
    },
    {
      name: 'an .exe directly without a shell wrapper',
      resolved: 'C:\\Program Files\\Tools\\fake-lsp.exe',
      args: ['--stdio', 'C:\\My Tools\\project'],
      comspec: undefined,
      expectedCommand: 'C:\\Program Files\\Tools\\fake-lsp.exe',
      expectedArgs: ['--stdio', 'C:\\My Tools\\project'],
      verbatim: undefined,
    },
  ])('spawns $name', async ({ resolved, args, comspec, expectedCommand, expectedArgs, verbatim }) => {
    const root = await createRoot();
    vi.stubEnv('ComSpec', comspec);
    const processes = createSpawnRecorder();
    const { runtime } = await connectSocket({
      root,
      config: (directory) => configFor(directory, [serverEntry({ command: 'fake-lsp', args })]),
      resolveExecutable: () => resolved,
      spawn: processes.spawn,
    });

    try {
      expect(processes.languageCalls()).toHaveLength(1);
      const [{ command, args: spawnedArgs, options }] = processes.languageCalls();
      expect(command).toBe(expectedCommand);
      expect(spawnedArgs).toEqual(expectedArgs);
      expect(options.windowsVerbatimArguments).toBe(verbatim);
      expect(options).toMatchObject({
        detached: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      expect(options.shell).toBeUndefined();
    } finally {
      await runtime.shutdown();
    }
  });

  test.each([
    ['a command token with cmd expansion', { resolved: 'C:\\Tools\\fake%PATH%.cmd', args: ['--stdio'] }],
    ['an argument with cmd expansion', { resolved: 'C:\\Tools\\fake-lsp.cmd', args: ['--stdio', '%PATH%'] }],
    ['an argument with delayed expansion', { resolved: 'C:\\Tools\\fake-lsp.cmd', args: ['--stdio', '!PATH!'] }],
    ['an argument with a quote', { resolved: 'C:\\Tools\\fake-lsp.cmd', args: ['--stdio', '"'] }],
  ])('refuses %s without spawning the shim', async (_name, { resolved, args }) => {
    const root = await createRoot();
    const processes = createSpawnRecorder();
    const { runtime, socket } = await connectSocket({
      root,
      config: (directory) => configFor(directory, [serverEntry({ command: 'fake-lsp', args })]),
      resolveExecutable: () => resolved,
      spawn: processes.spawn,
    });

    try {
      expect(processes.languageCalls()).toHaveLength(0);
      expect(processes.taskkillCalls()).toHaveLength(0);
      expect(socket.closedWith).toEqual({ code: 4500, reason: 'server-start-failed' });
    } finally {
      await runtime.shutdown();
    }
  });

  test('passes win32 and the normalized search environment to the executable resolver', async () => {
    const root = await createRoot();
    stubWindowsSearchEnv();
    const resolverCalls = [];
    const processes = createSpawnRecorder();
    const { runtime } = await connectSocket({
      root,
      buildAugmentedPath: windowsAugmentedPath,
      resolveExecutable: (command, options) => {
        resolverCalls.push({ command, options });
        return 'C:\\Tools\\fake-lsp.exe';
      },
      spawn: processes.spawn,
    });

    try {
      expect(resolverCalls.length).toBeGreaterThan(0);
      for (const call of resolverCalls) {
        expect(call.command).toBe('typescript-language-server');
        expect(call.options?.platform).toBe('win32');
        expect(call.options?.env).toMatchObject({
          PATH: WINDOWS_NORMALIZED_PATH,
          Path: WINDOWS_NORMALIZED_PATH,
          path: WINDOWS_NORMALIZED_PATH,
        });
      }
    } finally {
      await runtime.shutdown();
    }
  });

  test('normalizes child PATH aliases and applies configured environment case-insensitively', async () => {
    const root = await createRoot();
    stubWindowsSearchEnv();
    vi.stubEnv('lsp_mode', 'inherited');
    vi.stubEnv('KEEP_ME', 'inherited-value');
    vi.stubEnv('electron_run_as_node', '1');
    vi.stubEnv('node_channel_fd', '2');
    vi.stubEnv('bash_env', 'hook.sh');
    vi.stubEnv('env', 'hook-env');
    const processes = createSpawnRecorder();
    const { runtime } = await connectSocket({
      root,
      buildAugmentedPath: windowsAugmentedPath,
      config: (directory) => configFor(directory, [serverEntry({
        command: 'fake-lsp',
        env: {
          LSP_MODE: 'configured',
          CUSTOM_FLAG: 'yes',
          Electron_Run_As_Node: 'configured',
          Node_Channel_FD: '3',
          Bash_Env: 'configured.sh',
          ENV: 'configured-env',
        },
      })]),
      resolveExecutable: () => 'C:\\Tools\\fake-lsp.exe',
      spawn: processes.spawn,
    });

    try {
      expect(processes.languageCalls()).toHaveLength(1);
      const { env } = processes.languageCalls()[0].options;
      expect(env.PATH).toBe(WINDOWS_NORMALIZED_PATH);
      expect(env.Path).toBe(WINDOWS_NORMALIZED_PATH);
      expect(env.path).toBe(WINDOWS_NORMALIZED_PATH);
      expect(env.LSP_MODE).toBe('configured');
      expect(env.lsp_mode).toBeUndefined();
      expect(env.CUSTOM_FLAG).toBe('yes');
      expect(env.KEEP_ME).toBe('inherited-value');
      expect(Object.keys(env).filter((key) => PRIVATE_ENV_KEYS.has(key.toUpperCase()))).toEqual([]);
    } finally {
      await runtime.shutdown();
    }
  });

  test('kills the Windows process tree on socket close and escalates after two seconds', async () => {
    const root = await createRoot();
    const processes = createSpawnRecorder();
    const { runtime, socket } = await connectSocket({
      root,
      config: (directory) => configFor(directory, [serverEntry({ command: 'fake-lsp' })]),
      resolveExecutable: () => 'C:\\Tools\\fake-lsp.exe',
      spawn: processes.spawn,
    });

    try {
      vi.useFakeTimers();
      socket.emit('close');

      expect(processes.taskkillCalls()).toHaveLength(1);
      expectTaskkill(processes.taskkillCalls()[0], processes.child.pid);

      await vi.advanceTimersByTimeAsync(1999);
      expect(processes.taskkillCalls()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1);
      const forced = processes.taskkillCalls().filter(({ args }) => args.includes('/f'));
      expect(forced).toHaveLength(1);
      expectTaskkill(forced[0], processes.child.pid, { force: true });
      expect(processes.taskkillCalls()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      await runtime.shutdown();
    }
  });

  test('does not force-kill a Windows child that exits during the grace period', async () => {
    const root = await createRoot();
    const processes = createSpawnRecorder();
    const { runtime, socket } = await connectSocket({
      root,
      config: (directory) => configFor(directory, [serverEntry({ command: 'fake-lsp' })]),
      resolveExecutable: () => 'C:\\Tools\\fake-lsp.exe',
      spawn: processes.spawn,
    });

    try {
      vi.useFakeTimers();
      socket.emit('close');
      expectTaskkill(processes.taskkillCalls()[0], processes.child.pid);

      processes.child.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(5000);

      expect(processes.taskkillCalls()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      await runtime.shutdown();
    }
  });

  test('forces the Windows tree kill immediately on shutdown', async () => {
    const root = await createRoot();
    const processes = createSpawnRecorder();
    const { runtime } = await connectSocket({
      root,
      config: (directory) => configFor(directory, [serverEntry({ command: 'fake-lsp' })]),
      resolveExecutable: () => 'C:\\Tools\\fake-lsp.exe',
      spawn: processes.spawn,
    });

    try {
      await runtime.shutdown();
      const forced = processes.taskkillCalls().filter(({ args }) => args.includes('/f'));
      expect(forced).toHaveLength(1);
      expectTaskkill(forced[0], processes.child.pid, { force: true });
    } finally {
      await runtime.shutdown();
    }
  });

  test('forces the Windows tree kill immediately on a protocol error', async () => {
    const root = await createRoot();
    const processes = createSpawnRecorder();
    const { runtime, socket } = await connectSocket({
      root,
      config: (directory) => configFor(directory, [serverEntry({ command: 'fake-lsp' })]),
      resolveExecutable: () => 'C:\\Tools\\fake-lsp.exe',
      spawn: processes.spawn,
    });

    try {
      processes.child.stdout.write('Content-Length: nope\r\n\r\n');
      await tick();

      const forced = processes.taskkillCalls().filter(({ args }) => args.includes('/f'));
      expect(forced).toHaveLength(1);
      expectTaskkill(forced[0], processes.child.pid, { force: true });
      expect(socket.closedWith).toEqual({ code: 1011, reason: 'protocol-error' });
    } finally {
      await runtime.shutdown();
    }
  });

  test('contains a taskkill spawn throw without crashing', async () => {
    const root = await createRoot();
    const child = createFakeChild();
    const calls = [];
    const { runtime, socket } = await connectSocket({
      root,
      config: (directory) => configFor(directory, [serverEntry({ command: 'fake-lsp' })]),
      resolveExecutable: () => 'C:\\Tools\\fake-lsp.exe',
      spawn: (command, args, options) => {
        calls.push({ command, args, options });
        if (isTaskkillCommand(command)) throw new Error('taskkill unavailable');
        return child;
      },
    });

    try {
      expect(() => socket.emit('close')).not.toThrow();
      await tick();
      expect(calls.filter(({ command }) => isTaskkillCommand(command))).toHaveLength(1);
    } finally {
      await runtime.shutdown();
    }
  });

  test('contains a taskkill error event without crashing', async () => {
    const root = await createRoot();
    const processes = createSpawnRecorder();
    const { runtime, socket } = await connectSocket({
      root,
      config: (directory) => configFor(directory, [serverEntry({ command: 'fake-lsp' })]),
      resolveExecutable: () => 'C:\\Tools\\fake-lsp.exe',
      spawn: processes.spawn,
    });

    try {
      socket.emit('close');
      await tick();

      const [taskkillChild] = processes.taskkillChildren;
      expect(taskkillChild).toBeDefined();
      expect(() => taskkillChild.emit('error', new Error('taskkill failed'))).not.toThrow();
      await tick();
    } finally {
      await runtime.shutdown();
    }
  });
});

describe('LSP runtime sandbox policy', () => {
  const sandboxServers = () => [
    serverEntry({
      id: 'typescript',
      name: 'TypeScript',
      command: 'typescript-language-server',
      args: ['--stdio'],
      extensions: { ts: 'typescript' },
      enabled: true,
      env: { LSP_SECRET_TOKEN: 'never-return-this' },
      initializationOptions: { workspaceRoots: ['${workspaceRoot}'] },
    }),
    serverEntry({
      id: 'python',
      name: 'Python',
      command: 'missing-python-server',
      args: ['--lang', 'python'],
      extensions: { py: 'python' },
      enabled: false,
      env: { PY_SECRET: 'do-not-leak-either' },
      initializationOptions: { strict: true },
    }),
  ];

  const expectServerFields = (entry, { id, name, command, args, extensions, enabled, installed, initializationOptions }) => {
    expect(entry).toMatchObject({
      id,
      name,
      command,
      args,
      extensions,
      enabled,
      installed,
      initializationOptions,
    });
  };

  test('rejects upgrades with sandbox-blocked when the project policy denies sandboxing', async () => {
    const root = await createRoot();
    const directory = await realpath(root);
    const upgrade = vi.spyOn(WebSocketServer.prototype, 'handleUpgrade').mockImplementation(() => {});
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const processes = createSpawnRecorder();
    const rejections = [];
    const { runtime, server } = await createRuntime({
      root,
      config: configFor(directory),
      sandboxForDirectory: () => ({ launcher: 'nono' }),
      rejectWebSocketUpgrade: (_socket, status, reason) => rejections.push([status, reason]),
      spawn: processes.spawn,
    });

    try {
      await emitUpgrade(server, wsUrl(directory));

      expect(rejections).toEqual([[403, 'sandbox-blocked']]);
      expect(upgrade).not.toHaveBeenCalled();
      expect(processes.calls).toHaveLength(0);

      await runtime.shutdown();
      expect(kill).not.toHaveBeenCalled();
      expect(server.listenerCount('upgrade')).toBe(0);
    } finally {
      await runtime.shutdown();
    }
  });

  test('checks directory trust before consulting the sandbox policy for every server', async () => {
    const trustedRoot = await createRoot();
    const untrustedRoot = await createRoot();
    const trustedDirectory = await realpath(trustedRoot);
    const untrustedDirectory = await realpath(untrustedRoot);
    const upgrade = vi.spyOn(WebSocketServer.prototype, 'handleUpgrade').mockImplementation(() => {});
    const processes = createSpawnRecorder();
    const rejections = [];
    const sandboxCalls = [];
    const { runtime, server } = await createRuntime({
      root: trustedRoot,
      config: {
        version: 1,
        servers: [
          serverEntry({ id: 'typescript', name: 'TypeScript' }),
          serverEntry({ id: 'python', name: 'Python', command: 'typescript-language-server' }),
        ],
        trustedDirectories: [trustedDirectory],
      },
      sandboxForDirectory: (value) => {
        sandboxCalls.push(value);
        return { launcher: 'nono' };
      },
      rejectWebSocketUpgrade: (_socket, status, reason) => rejections.push([status, reason]),
      spawn: processes.spawn,
    });

    try {
      await emitUpgrade(server, wsUrl(untrustedDirectory, 'typescript'));
      await emitUpgrade(server, wsUrl(untrustedDirectory, 'python'));

      expect(rejections).toEqual([[403, 'trust-required'], [403, 'trust-required']]);
      expect(sandboxCalls).toEqual([]);
      expect(upgrade).not.toHaveBeenCalled();
      expect(processes.calls).toHaveLength(0);

      await emitUpgrade(server, wsUrl(trustedDirectory, 'typescript'));

      expect(sandboxCalls.length).toBeGreaterThan(0);
      expect(sandboxCalls.every((value) => value === trustedDirectory)).toBe(true);
      expect(rejections).toEqual([
        [403, 'trust-required'],
        [403, 'trust-required'],
        [403, 'sandbox-blocked'],
      ]);
      expect(upgrade).not.toHaveBeenCalled();
      expect(processes.calls).toHaveLength(0);
    } finally {
      await runtime.shutdown();
    }
  });

  test('allows upgrades unchanged when the sandbox policy returns null', async () => {
    const root = await createRoot();
    const directory = await realpath(root);
    const processes = createSpawnRecorder();
    const socket = createFakeWebSocket();
    const sandboxCalls = [];
    const handleUpgrade = vi.spyOn(WebSocketServer.prototype, 'handleUpgrade')
      .mockImplementation((_req, _socket, _head, callback) => callback(socket));
    const kills = [];
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      kills.push([pid, signal]);
      if (pid === -processes.child.pid) queueMicrotask(() => processes.child.emit('exit', null, signal));
      return true;
    });
    const { runtime, server } = await createRuntime({
      root,
      config: configFor(directory),
      sandboxForDirectory: (value) => {
        sandboxCalls.push(value);
        return null;
      },
      spawn: processes.spawn,
    });

    try {
      await emitUpgrade(server, wsUrl(directory));

      expect(sandboxCalls.length).toBeGreaterThan(0);
      expect(sandboxCalls.every((value) => value === directory)).toBe(true);
      expect(handleUpgrade).toHaveBeenCalledTimes(1);
      expect(processes.languageCalls()).toHaveLength(1);
      const [{ command, args, options }] = processes.languageCalls();
      expect(command).toBe('typescript-language-server');
      expect(args).toEqual(['--stdio']);
      expect(options).toMatchObject({ cwd: directory });
      expect(socket.closedWith).toBeUndefined();
    } finally {
      await runtime.shutdown();
    }
  });

  test.each([
    ['synchronously throws', () => { throw new Error('sandbox policy unavailable'); }],
    ['rejects asynchronously', async () => { throw new Error('sandbox policy unavailable'); }],
  ])('rejects upgrades with sandbox-blocked when the sandbox policy %s', async (_name, sandboxForDirectory) => {
    const root = await createRoot();
    const directory = await realpath(root);
    const upgrade = vi.spyOn(WebSocketServer.prototype, 'handleUpgrade').mockImplementation(() => {});
    const processes = createSpawnRecorder();
    const rejections = [];
    const { runtime, server } = await createRuntime({
      root,
      config: configFor(directory),
      sandboxForDirectory,
      rejectWebSocketUpgrade: (_socket, status, reason) => rejections.push([status, reason]),
      spawn: processes.spawn,
    });

    try {
      await emitUpgrade(server, wsUrl(directory));

      expect(rejections).toEqual([[403, 'sandbox-blocked']]);
      expect(upgrade).not.toHaveBeenCalled();
      expect(processes.calls).toHaveLength(0);
    } finally {
      await runtime.shutdown();
    }
  });

  test('GET /api/lsp/servers reports allowed servers with resolved directory and blocked false', async () => {
    const root = await createRoot();
    const directory = await realpath(root);
    const linkDirectory = path.join(directory, 'project-link');
    await symlink(directory, linkDirectory);
    const { app, routes } = createAppMock();
    const sandboxCalls = [];
    const { runtime } = await createRuntime({
      root,
      config: configFor(directory, sandboxServers()),
      app,
      sandboxForDirectory: async (value) => {
        sandboxCalls.push(value);
        return null;
      },
    });

    try {
      const res = await callRoute(routes, 'GET', '/api/lsp/servers', { query: { directory: linkDirectory } });

      expect(res.statusCode).toBe(200);
      expect(sandboxCalls.length).toBeGreaterThan(0);
      expect(sandboxCalls.every((value) => value === directory)).toBe(true);
      expect(res.payload.directory).toBe(directory);
      expect(res.payload.trusted).toBe(true);
      expect(res.payload.servers).toHaveLength(2);

      const byId = Object.fromEntries(res.payload.servers.map((entry) => [entry.id, entry]));
      expectServerFields(byId.typescript, {
        id: 'typescript',
        name: 'TypeScript',
        command: 'typescript-language-server',
        args: ['--stdio'],
        extensions: { ts: 'typescript' },
        enabled: true,
        installed: true,
        initializationOptions: { workspaceRoots: ['${workspaceRoot}'] },
      });
      expectServerFields(byId.python, {
        id: 'python',
        name: 'Python',
        command: 'missing-python-server',
        args: ['--lang', 'python'],
        extensions: { py: 'python' },
        enabled: false,
        installed: false,
        initializationOptions: { strict: true },
      });
      for (const entry of res.payload.servers) {
        expect(entry.blocked).toBe(false);
        expect(entry.blockedReason ?? null).toBeNull();
        expect(entry).not.toHaveProperty('env');
      }
      const serialized = JSON.stringify(res.payload);
      expect(serialized).not.toContain('never-return-this');
      expect(serialized).not.toContain('do-not-leak-either');
    } finally {
      await runtime.shutdown();
    }
  });

  test('GET /api/lsp/servers marks every server blocked when the policy denies sandboxing', async () => {
    const root = await createRoot();
    const directory = await realpath(root);
    const linkDirectory = path.join(directory, 'project-link');
    await symlink(directory, linkDirectory);
    const { app, routes } = createAppMock();
    const sandboxCalls = [];
    const { runtime } = await createRuntime({
      root,
      config: configFor(directory, sandboxServers()),
      app,
      sandboxForDirectory: async (value) => {
        sandboxCalls.push(value);
        return { launcher: 'nono' };
      },
    });

    try {
      const res = await callRoute(routes, 'GET', '/api/lsp/servers', { query: { directory: linkDirectory } });

      expect(res.statusCode).toBe(200);
      expect(sandboxCalls.length).toBeGreaterThan(0);
      expect(sandboxCalls.every((value) => value === directory)).toBe(true);
      expect(res.payload.directory).toBe(directory);
      expect(res.payload.servers).toHaveLength(2);

      const byId = Object.fromEntries(res.payload.servers.map((entry) => [entry.id, entry]));
      expectServerFields(byId.typescript, {
        id: 'typescript',
        name: 'TypeScript',
        command: 'typescript-language-server',
        args: ['--stdio'],
        extensions: { ts: 'typescript' },
        enabled: true,
        installed: true,
        initializationOptions: { workspaceRoots: ['${workspaceRoot}'] },
      });
      expectServerFields(byId.python, {
        id: 'python',
        name: 'Python',
        command: 'missing-python-server',
        args: ['--lang', 'python'],
        extensions: { py: 'python' },
        enabled: false,
        installed: false,
        initializationOptions: { strict: true },
      });
      for (const entry of res.payload.servers) {
        expect(entry.blocked).toBe(true);
        expect(entry.blockedReason).toBe('sandbox');
        expect(entry).not.toHaveProperty('env');
      }
      const serialized = JSON.stringify(res.payload);
      expect(serialized).not.toContain('never-return-this');
      expect(serialized).not.toContain('do-not-leak-either');
    } finally {
      await runtime.shutdown();
    }
  });

  test.each([
    ['synchronously throws', () => { throw new Error('sandbox policy unavailable'); }],
    ['rejects asynchronously', async () => { throw new Error('sandbox policy unavailable'); }],
  ])('GET /api/lsp/servers marks servers blocked when the sandbox policy %s', async (_name, sandboxForDirectory) => {
    const root = await createRoot();
    const directory = await realpath(root);
    const { app, routes } = createAppMock();
    const sandboxCalls = [];
    const { runtime } = await createRuntime({
      root,
      config: configFor(directory, sandboxServers()),
      app,
      sandboxForDirectory: (value) => {
        sandboxCalls.push(value);
        return sandboxForDirectory();
      },
    });

    try {
      const res = await callRoute(routes, 'GET', '/api/lsp/servers', { query: { directory } });

      expect(res.statusCode).toBe(200);
      expect(sandboxCalls.length).toBeGreaterThan(0);
      expect(sandboxCalls.every((value) => value === directory)).toBe(true);
      expect(res.payload.servers).toHaveLength(2);
      for (const entry of res.payload.servers) {
        expect(entry.blocked).toBe(true);
        expect(entry.blockedReason).toBe('sandbox');
      }
    } finally {
      await runtime.shutdown();
    }
  });

  test('blocks every configured server and leaves no process behind when sandboxing is denied', async () => {
    const root = await createRoot();
    const directory = await realpath(root);
    const { app, routes } = createAppMock();
    const upgrade = vi.spyOn(WebSocketServer.prototype, 'handleUpgrade').mockImplementation(() => {});
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const processes = createSpawnRecorder();
    const rejections = [];
    const servers = [
      serverEntry({ id: 'typescript', name: 'TypeScript' }),
      serverEntry({ id: 'python', name: 'Python', command: 'typescript-language-server' }),
    ];
    const { runtime, server } = await createRuntime({
      root,
      config: configFor(directory, servers),
      app,
      sandboxForDirectory: () => ({ launcher: 'nono' }),
      rejectWebSocketUpgrade: (_socket, status, reason) => rejections.push([status, reason]),
      spawn: processes.spawn,
    });

    try {
      const res = await callRoute(routes, 'GET', '/api/lsp/servers', { query: { directory } });
      expect(res.statusCode).toBe(200);
      expect(res.payload.servers).toHaveLength(2);
      for (const entry of res.payload.servers) {
        expect(entry.blocked).toBe(true);
        expect(entry.blockedReason).toBe('sandbox');
      }

      await emitUpgrade(server, wsUrl(directory, 'typescript'));
      await emitUpgrade(server, wsUrl(directory, 'python'));

      expect(rejections).toEqual([
        [403, 'sandbox-blocked'],
        [403, 'sandbox-blocked'],
      ]);
      expect(upgrade).not.toHaveBeenCalled();
      expect(processes.calls).toHaveLength(0);

      await runtime.shutdown();
      expect(kill).not.toHaveBeenCalled();
      expect(server.listenerCount('upgrade')).toBe(0);
    } finally {
      await runtime.shutdown();
    }
  });
});
