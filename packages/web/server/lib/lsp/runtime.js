/**
 * LSP HTTP routes and the `/api/lsp/ws` upgrade handler.
 *
 * One WebSocket carries one language-server process. The browser speaks raw
 * LSP JSON bodies in text frames; the child speaks the base protocol, so the
 * socket side is unframed and the child side goes through ./framing.js.
 * Upgrade gating follows the terminal/STT pattern: pathname guard,
 * live-revocation generation captured before any await, UI session + origin
 * check when UI auth is on, cross-site check when it is off, and a
 * verify-registration barrier before handleUpgrade.
 */

import { spawn as spawnProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';

import {
  createExecutableSearchEnv,
  findExecutableOnPath,
  isExecutableFile,
  resolveExecutableLaunchTarget,
} from '../tunnels/executable-search.js';
import { toSpawnable } from '../server/windows-command.js';
import { createLspConfigStore } from './config-store.js';
import { LSP_MAX_MESSAGE_BYTES, LspMessageReader, encodeLspMessage } from './framing.js';
import { LSP_SERVER_PRESETS } from './presets.js';

const LSP_WS_PATH = '/api/lsp/ws';

const TERMINATION_GRACE_MS = 2000;
const STDERR_TAIL_BYTES = 8 * 1024;
const INHERITED_ENV_KEYS_TO_DROP = ['ELECTRON_RUN_AS_NODE', 'NODE_CHANNEL_FD', 'BASH_ENV', 'ENV'];

const parseRequestUrl = (value) => {
  try {
    return new URL(value, 'http://localhost');
  } catch {
    return null;
  }
};

const queryValue = (req, key) => {
  const value = req?.query?.[key];
  return Array.isArray(value) ? value[0] : value;
};

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const toBodyString = (raw) => {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (Array.isArray(raw)) {
    return Buffer.concat(raw.map((part) => (Buffer.isBuffer(part) ? part : Buffer.from(part)))).toString('utf8');
  }
  if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  return String(raw);
};

const isValidationError = (error) => error?.message === 'LSP configuration is invalid';

export function createLspRuntime({
  app,
  server,
  express,
  uiAuthController,
  liveRevocation = null,
  isRequestOriginAllowed,
  isCrossSiteRequest,
  rejectWebSocketUpgrade,
  sandboxForDirectory,
  dataDir,
  buildAugmentedPath = () => process.env.PATH ?? '',
  resolveExecutable,
  spawn = spawnProcess,
  platform = process.platform,
  configStore,
}) {
  const store = configStore ?? createLspConfigStore({
    file: path.join(dataDir, 'lsp', 'config.json'),
    presets: LSP_SERVER_PRESETS,
  });

  const rejectUpgrade = typeof rejectWebSocketUpgrade === 'function'
    ? rejectWebSocketUpgrade
    : (socket) => { try { socket.destroy(); } catch { /* already gone */ } };

  const isWindows = platform === 'win32';

  // Windows spells its variables in any case, so a copied environment can hold
  // several PATH aliases. Collapsing them first leaves one PATH for the search
  // helper to normalize.
  const envWithoutPathAliases = (source) => {
    const env = {};
    for (const [key, value] of Object.entries(source)) {
      if (isWindows && key.toUpperCase() === 'PATH') continue;
      env[key] = value;
    }
    return env;
  };

  const buildSearchEnv = () => {
    const augmentedPath = buildAugmentedPath();
    if (!isWindows) return { ...process.env, PATH: augmentedPath };
    const env = envWithoutPathAliases(process.env);
    if (augmentedPath) env.PATH = augmentedPath;
    return createExecutableSearchEnv({ env, platform });
  };

  const resolveCommand = (command) => {
    const trimmed = typeof command === 'string' ? command.trim() : '';
    if (!trimmed) return null;
    try {
      if (typeof resolveExecutable === 'function') {
        const resolved = resolveExecutable(trimmed, { platform, env: buildSearchEnv() });
        return typeof resolved === 'string' && resolved.trim() ? resolved : null;
      }
      if (trimmed.includes('/') || trimmed.includes('\\')) {
        if (!isWindows) {
          fs.accessSync(trimmed, fs.constants.X_OK);
          return trimmed;
        }
        return isExecutableFile(trimmed, { platform }) ? trimmed : null;
      }
      const searchEnv = buildSearchEnv();
      // Windows resolves through PATHEXT and app execution aliases, which may
      // launch without stat permission, so an unfound name is still attempted.
      if (isWindows) return resolveExecutableLaunchTarget(trimmed, { platform, env: searchEnv })?.command ?? null;
      return findExecutableOnPath(trimmed, { env: searchEnv });
    } catch {
      return null;
    }
  };

  const buildChildEnv = (serverEnv) => {
    const augmentedPath = buildAugmentedPath();
    const configured = isRecord(serverEnv) ? serverEnv : {};
    const env = envWithoutPathAliases(process.env);
    if (isWindows) {
      if (augmentedPath) env.PATH = augmentedPath;
      // A configured key replaces any inherited spelling of the same name.
      for (const [key, value] of Object.entries(configured)) {
        const upper = key.toUpperCase();
        for (const existing of Object.keys(env)) {
          if (existing !== key && existing.toUpperCase() === upper) delete env[existing];
        }
        env[key] = value;
      }
      // Applied last: a configured env entry must not reintroduce the daemon
      // handles or shell startup hooks this child must never inherit.
      for (const key of Object.keys(env)) {
        if (INHERITED_ENV_KEYS_TO_DROP.includes(key.toUpperCase())) delete env[key];
      }
      return createExecutableSearchEnv({ env, platform });
    }
    if (augmentedPath) env.PATH = augmentedPath;
    for (const [key, value] of Object.entries(configured)) env[key] = value;
    // Applied last: a configured env entry must not reintroduce the daemon
    // handles or shell startup hooks this child must never inherit.
    for (const key of INHERITED_ENV_KEYS_TO_DROP) delete env[key];
    return env;
  };

  const resolveDirectory = async (value) => {
    if (typeof value !== 'string' || !value.trim() || !path.isAbsolute(value.trim())) return null;
    try {
      const requested = path.resolve(value.trim());
      const stats = await fs.promises.stat(requested);
      if (!stats.isDirectory()) return null;
      return await fs.promises.realpath(requested);
    } catch {
      return null;
    }
  };

  const directoryKey = (value) => (platform === 'win32'
    ? path.resolve(value).toLowerCase()
    : path.resolve(value));

  const isTrustedDirectory = (trustedDirectories, directory) => {
    const target = directoryKey(directory);
    return (Array.isArray(trustedDirectories) ? trustedDirectories : [])
      .some((entry) => typeof entry === 'string' && directoryKey(entry) === target);
  };

  const isInstalled = async (command) => {
    try {
      return Boolean(await resolveCommand(command));
    } catch {
      return false;
    }
  };

  // A non-null policy result means the project runs inside nono, so a language
  // server cannot be launched here. A policy failure fails closed.
  const isSandboxBlocked = async (directory) => {
    if (typeof sandboxForDirectory !== 'function') return false;
    try {
      return (await sandboxForDirectory(directory)) != null;
    } catch {
      return true;
    }
  };

  const jsonBody = typeof express?.json === 'function'
    ? express.json({ limit: '1mb' })
    : (_req, _res, next) => next?.();

  const readConfig = () => store.read();

  app.get('/api/lsp/config', async (_req, res) => {
    try {
      res.json(store.publicConfig(await readConfig()));
    } catch (error) {
      res.status(500).json({ error: error?.message || 'Failed to read LSP configuration' });
    }
  });

  app.put('/api/lsp/config', jsonBody, async (req, res) => {
    const changes = req.body ?? {};
    if (!isRecord(changes)) {
      res.status(400).json({ error: 'LSP configuration is invalid' });
      return;
    }
    try {
      const config = await store.write({
        servers: changes.servers,
        trustedDirectories: changes.trustedDirectories,
      });
      res.json(store.publicConfig(config));
    } catch (error) {
      res.status(isValidationError(error) ? 400 : 500).json({ error: error?.message || 'Failed to write LSP configuration' });
    }
  });

  app.get('/api/lsp/servers', async (req, res) => {
    try {
      const directory = await resolveDirectory(queryValue(req, 'directory'));
      if (!directory) {
        res.status(400).json({ error: 'Invalid directory' });
        return;
      }
      const config = await readConfig();
      const blocked = await isSandboxBlocked(directory);
      const servers = await Promise.all((Array.isArray(config?.servers) ? config.servers : []).map(async (entry) => ({
        id: entry.id,
        name: entry.name,
        command: entry.command,
        args: entry.args,
        extensions: entry.extensions,
        enabled: entry.enabled,
        installed: await isInstalled(entry.command),
        initializationOptions: entry.initializationOptions,
        blocked,
        ...(blocked ? { blockedReason: 'sandbox' } : {}),
      })));
      res.json({
        directory,
        trusted: isTrustedDirectory(config.trustedDirectories, directory),
        servers,
      });
    } catch (error) {
      res.status(500).json({ error: error?.message || 'Failed to read LSP servers' });
    }
  });

  app.post('/api/lsp/trust', jsonBody, async (req, res) => {
    try {
      const directory = await resolveDirectory(req.body?.directory);
      if (!directory) {
        res.status(400).json({ error: 'Invalid directory' });
        return;
      }
      const config = await store.trust(directory);
      res.json({ trustedDirectories: config.trustedDirectories });
    } catch (error) {
      res.status(isValidationError(error) ? 400 : 500).json({ error: error?.message || 'Failed to trust directory' });
    }
  });

  app.delete('/api/lsp/trust', async (req, res) => {
    try {
      const requested = queryValue(req, 'directory');
      if (typeof requested !== 'string' || !requested.trim() || !path.isAbsolute(requested.trim())) {
        res.status(400).json({ error: 'Invalid directory' });
        return;
      }
      // A removed directory must still be untrustable: fall back to the
      // normalized path when it no longer exists or is not a directory.
      const directory = await resolveDirectory(requested) ?? path.resolve(requested.trim());
      const config = await store.untrust(directory);
      res.json({ trustedDirectories: config.trustedDirectories });
    } catch (error) {
      res.status(isValidationError(error) ? 400 : 500).json({ error: error?.message || 'Failed to untrust directory' });
    }
  });

  const children = new Set();
  let wsServer = new WebSocketServer({ noServer: true, maxPayload: LSP_MAX_MESSAGE_BYTES });
  wsServer.on('error', () => { /* a failed socket must not take the server down */ });

  const terminateWindowsTree = (child, force) => {
    const pid = child?.pid;
    // taskkill ends the whole tree: a language server routinely starts helper
    // processes that would outlive a plain child.kill() on Windows.
    if (Number.isInteger(pid) && pid > 0) {
      try {
        const killer = spawn('taskkill', ['/pid', String(pid), '/t', ...(force ? ['/f'] : [])], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer?.on?.('error', () => { /* the tree may already be gone */ });
        killer?.unref?.();
        return;
      } catch {
        /* fall through to the direct kill below */
      }
    }
    try { child?.kill(force ? 'SIGKILL' : 'SIGTERM'); } catch { /* already gone */ }
  };

  const terminateChild = (state, force) => {
    if (!state || state.exited) return;
    // One pending termination per child: the grace timer owns the SIGKILL.
    if (!force && state.killTimer) return;
    if (force && state.killTimer) {
      clearTimeout(state.killTimer);
      state.killTimer = null;
    }
    const child = state.child;
    if (isWindows) {
      terminateWindowsTree(child, force);
      if (force) return;
      state.killTimer = setTimeout(() => {
        state.killTimer = null;
        terminateChild(state, true);
      }, TERMINATION_GRACE_MS);
      state.killTimer.unref?.();
      return;
    }
    const pid = child.pid;
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM'); } catch { /* already gone */ }
    } else {
      try { child.kill(force ? 'SIGKILL' : 'SIGTERM'); } catch { /* already gone */ }
    }
    if (force) return;
    state.killTimer = setTimeout(() => {
      state.killTimer = null;
      terminateChild(state, true);
    }, TERMINATION_GRACE_MS);
    state.killTimer.unref?.();
  };

  wsServer.on('connection', (socket, _req, context) => {
    const entry = context?.server;
    const directory = context?.directory;
    if (!entry || !directory) {
      try { socket.close(1011, 'invalid-context'); } catch { /* already closed */ }
      return;
    }

    const reader = new LspMessageReader({ maxMessageBytes: LSP_MAX_MESSAGE_BYTES });
    let socketClosed = false;
    let stderrTail = Buffer.alloc(0);
    let state = null;

    const closeSocket = (code, reason) => {
      if (socketClosed) return;
      socketClosed = true;
      try { socket.close(code, reason); } catch { /* already closed */ }
    };

    let child;
    try {
      const childEnv = buildChildEnv(entry.env);
      const spawnOptions = {
        cwd: directory,
        detached: !isWindows,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: childEnv,
      };
      let launch = { command: entry.command, args: entry.args ?? [] };
      if (isWindows) {
        const resolved = resolveCommand(entry.command);
        const spawnable = resolved ? toSpawnable(resolved, launch.args, { platform, env: childEnv }) : null;
        if (!spawnable) {
          closeSocket(4500, 'server-start-failed');
          return;
        }
        launch = spawnable;
        Object.assign(spawnOptions, spawnable.options);
      }
      child = spawn(launch.command, launch.args, spawnOptions);
    } catch {
      closeSocket(4500, 'server-start-failed');
      return;
    }
    if (!child || typeof child.on !== 'function') {
      closeSocket(4500, 'server-start-failed');
      return;
    }

    state = { child, exited: false, killTimer: null };
    children.add(state);

    child.on('exit', (code, signal) => {
      state.exited = true;
      if (state.killTimer) {
        clearTimeout(state.killTimer);
        state.killTimer = null;
      }
      children.delete(state);
      const abnormal = signal !== null && signal !== undefined ? true : code !== 0;
      if (abnormal && stderrTail.length > 0) {
        console.error(`[lsp] ${entry.id} exited (${signal ?? code}): ${stderrTail.toString('utf8')}`);
      }
      if (!socketClosed) closeSocket(4501, 'server-exited');
    });
    child.on('error', () => {
      terminateChild(state, false);
      closeSocket(4500, 'server-start-failed');
    });
    child.stdin?.on('error', () => { /* the exit/error handler owns the socket */ });
    child.stdout?.on('error', () => { /* a broken pipe is reported through exit */ });
    child.stderr?.on('error', () => { /* a broken pipe is reported through exit */ });
    child.stdout?.on('data', (chunk) => {
      let bodies;
      try {
        bodies = reader.push(chunk);
      } catch {
        terminateChild(state, isWindows);
        closeSocket(1011, 'protocol-error');
        return;
      }
      for (const body of bodies) {
        if (socket.readyState !== 1) continue;
        try { socket.send(body); } catch { /* the socket is gone */ }
      }
    });
    child.stderr?.on('data', (chunk) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderrTail = Buffer.concat([stderrTail, bytes]);
      if (stderrTail.length > STDERR_TAIL_BYTES) {
        stderrTail = stderrTail.subarray(stderrTail.length - STDERR_TAIL_BYTES);
      }
    });

    socket.on('message', (raw, isBinary) => {
      if (socketClosed) return;
      if (isBinary) {
        terminateChild(state, isWindows);
        closeSocket(1003, 'text frames required');
        return;
      }
      let body;
      try { body = toBodyString(raw); } catch { return; }
      if (Buffer.byteLength(body, 'utf8') > LSP_MAX_MESSAGE_BYTES) {
        terminateChild(state, isWindows);
        closeSocket(1009, 'message too large');
        return;
      }
      try {
        child.stdin.write(encodeLspMessage(body));
      } catch {
        terminateChild(state, false);
        closeSocket(4500, 'server-start-failed');
      }
    });

    socket.on('close', () => {
      socketClosed = true;
      terminateChild(state, false);
    });
    socket.on('error', () => { /* close follows */ });
  });

  const trackUpgradePrincipal = (socket, principal, generation) => {
    if (!principal || typeof liveRevocation?.trackLiveConnection !== 'function') return null;
    let tracked;
    try {
      tracked = liveRevocation.trackLiveConnection({
        principal,
        close: () => {
          if (!socket.destroyed) socket.destroy();
        },
        generation,
      });
    } catch {
      try { if (!socket.destroyed) socket.destroy(); } catch { /* already gone */ }
      return { active: false, end: () => {}, revoke: () => false };
    }
    socket.once('close', () => tracked.end());
    return tracked;
  };

  const upgradeHandler = (req, socket, head) => {
    const url = parseRequestUrl(req.url);
    if (!url || url.pathname !== LSP_WS_PATH) return;
    void (async () => {
      try {
        let principal = null;
        let generation;
        try {
          if (typeof liveRevocation?.getGeneration === 'function') generation = liveRevocation.getGeneration();
        } catch {
          generation = undefined;
        }
        if (uiAuthController?.enabled) {
          principal = await uiAuthController.ensureSessionToken(req, null);
          if (!principal) { rejectUpgrade(socket, 401, 'UI authentication required'); return; }
          if (typeof isRequestOriginAllowed !== 'function' || !await isRequestOriginAllowed(req)) {
            rejectUpgrade(socket, 403, 'Invalid origin');
            return;
          }
        } else if (typeof isCrossSiteRequest === 'function' && await isCrossSiteRequest(req)) {
          rejectUpgrade(socket, 403, 'Invalid origin');
          return;
        }
        if (!wsServer) { rejectUpgrade(socket, 503, 'LSP WebSocket unavailable'); return; }

        const serverId = url.searchParams.get('server')?.trim() ?? '';
        const directory = await resolveDirectory(url.searchParams.get('directory'));
        if (!directory || !serverId) { rejectUpgrade(socket, 400, 'invalid-directory'); return; }

        let config;
        try {
          config = await readConfig();
        } catch {
          rejectUpgrade(socket, 500, 'config-unavailable');
          return;
        }
        const entry = (Array.isArray(config?.servers) ? config.servers : [])
          .find((candidate) => candidate.id === serverId && candidate.enabled);
        if (!entry) { rejectUpgrade(socket, 404, 'unknown-server'); return; }
        if (!isTrustedDirectory(config.trustedDirectories, directory)) {
          rejectUpgrade(socket, 403, 'trust-required');
          return;
        }
        if (await isSandboxBlocked(directory)) {
          rejectUpgrade(socket, 403, 'sandbox-blocked');
          return;
        }
        if (!await isInstalled(entry.command)) { rejectUpgrade(socket, 404, 'executable-not-found'); return; }

        const tracked = trackUpgradePrincipal(socket, principal, generation);
        if (principal && tracked && tracked.active === false) return;
        wsServer.handleUpgrade(req, socket, head, (ws) => {
          wsServer.emit('connection', ws, req, { directory, server: entry });
        });
      } catch {
        rejectUpgrade(socket, 500, 'Upgrade failed');
      }
    })();
  };
  server.on('upgrade', upgradeHandler);

  const shutdown = async () => {
    server.off('upgrade', upgradeHandler);
    for (const state of [...children]) terminateChild(state, true);
    children.clear();
    if (!wsServer) return;
    for (const client of wsServer.clients) client.terminate();
    const current = wsServer;
    wsServer = null;
    await Promise.race([
      new Promise((resolve) => current.close(resolve)),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
  };

  return { shutdown };
}
