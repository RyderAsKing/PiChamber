import { randomUUID } from 'node:crypto';

import { resolveLinuxPtyLaunch } from '../inherited-env.js';
import { serveAuthenticatedWebSocket } from '../security/authenticated-websocket.js';
import { isShellInFront } from './foreground.js';
import { sanitizeTerminalHistoryChunk } from './history.js';
import { createTerminalShellResolver, getPromptMarkSetup, getTerminalShellLoginArgs, normalizeTerminalShell, shellIdFromPath } from './shells.js';
import {
  TERMINAL_WS_MAX_PAYLOAD_BYTES,
  TERMINAL_WS_PATH,
  createTerminalWsControlFrame,
  readTerminalWsControlFrame,
} from './terminal-ws-protocol.js';
import { consumeTerminalThemeQueries, terminalThemeModeReport } from './theme-response.js';

const MAX_SESSIONS = 20;
const MAX_HISTORY_BYTES = 512 * 1024;
const MAX_INPUT_CHARS = 65_536;
const MAX_COLS = 1000;
const MAX_ROWS = 500;
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const IDLE_SWEEP_MS = 5 * 60 * 1000;
const TERMINATION_GRACE_MS = 1000;
const RUNTIME = typeof globalThis.Bun === 'undefined' ? 'node' : 'bun';
// Variables of the server's own process that must not reach a person's shell.
// AppImage exports ARGV0, which zsh would use as argv[0] for every command.
const PRIVATE_VARIABLES = ['ARGV0', 'BASH_XTRACEFD', 'BASH_ENV', 'ENV', 'ELECTRON_RUN_AS_NODE'];

const httpError = (status, message) => Object.assign(new Error(message), { status });

const checkSize = (cols, rows) => {
  const fits = (value, max) => Number.isInteger(value) && value >= 1 && value <= max;
  if (!fits(cols, MAX_COLS) || !fits(rows, MAX_ROWS)) throw httpError(400, 'Invalid terminal dimensions');
};

const trimHistory = (history) => {
  const bytes = Buffer.from(history);
  if (bytes.byteLength <= MAX_HISTORY_BYTES) return history;
  let start = bytes.byteLength - MAX_HISTORY_BYTES;
  while (start < bytes.byteLength && (bytes[start] & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString('utf8');
};

const importPtyProvider = async () => {
  if (RUNTIME === 'bun') {
    try {
      return { spawn: (await import('bun-pty')).spawn, backend: 'bun-pty' };
    } catch { /* node-pty below */ }
  }
  return { spawn: (await import('node-pty')).spawn, backend: 'node-pty' };
};

const killProcess = (pty, force) => {
  // The group first, so what the shell started ends with it.
  if (process.platform !== 'win32' && pty.pid > 0) {
    try { process.kill(-pty.pid, force ? 'SIGKILL' : 'SIGTERM'); } catch { /* already gone */ }
  }
  try { pty.kill(force ? 'SIGKILL' : undefined); } catch { /* already gone */ }
};

export function createTerminalRuntime({
  app, server, fs, path, uiAuthController, liveRevocation, security, buildAugmentedPath, findExecutable, isExecutable,
  loadPtyProvider = importPtyProvider, terminalTerminationGraceMs = TERMINATION_GRACE_MS,
}) {
  const sessions = new Map();
  const pendingCreates = new Map();
  const pendingRestarts = new Map();
  const pendingTerminations = new Set();
  // Each connected socket, with the ids of the terminals it watches.
  const attachments = new Map();
  let ptyProvider = null;
  const shellResolver = createTerminalShellResolver({ fs, path, findExecutable, isExecutable });

  const spawnPty = async ({ cwd, cols, rows, themeMode, shell, loginShell }) => {
    ptyProvider ??= loadPtyProvider();
    const provider = await ptyProvider;
    const { id, executables } = await shellResolver.resolve(shell);
    let lastError = new Error('No executable shell found');
    for (const executable of executables) {
      const loginArgs = loginShell ? getTerminalShellLoginArgs(executable) : [];
      if (!loginArgs) throw new Error(`Terminal shell "${id}" does not support login mode`);
      const env = {
        ...process.env,
        PATH: buildAugmentedPath(),
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        COLORFGBG: themeMode === 'light' ? '0;15' : '15;0',
        PICHAMBER_SERVER_TERMINAL: '1',
        // The daemon's IPC fd is closed inside the PTY. An explicit override is
        // required because bun-pty also inherits Bun's native process environment.
        NODE_CHANNEL_FD: '',
      };
      for (const name of PRIVATE_VARIABLES) delete env[name];
      const marks = getPromptMarkSetup(executable, env);
      Object.assign(env, marks.env);
      const launch = resolveLinuxPtyLaunch(executable, [...loginArgs, ...marks.args]);
      const options = { name: 'xterm-256color', cwd, cols, rows, env, ...(process.platform === 'win32' ? { useConpty: true } : {}) };
      try {
        return { process: provider.spawn(launch.executable, launch.args, options), backend: provider.backend, shellId: shellIdFromPath(executable) };
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  };

  /** Ends a process: at once with `force`, else after it had a moment to exit by itself. */
  const terminate = (pty, { force = false } = {}) => {
    if (!pty) return;
    if (force) return killProcess(pty, true);
    const termination = new Promise((resolve) => {
      const timeout = setTimeout(() => { killProcess(pty, true); resolve(); }, terminalTerminationGraceMs);
      pty.onExit(() => { clearTimeout(timeout); resolve(); });
      killProcess(pty, false);
    }).finally(() => pendingTerminations.delete(termination));
    pendingTerminations.add(termination);
    return termination;
  };

  const send = (socket, message) => {
    if (socket.readyState === 1) socket.send(createTerminalWsControlFrame({ ...message, v: 3 }), { binary: true });
  };

  const publish = (session, event) => {
    session.sequence += 1;
    for (const [socket, ids] of attachments) {
      if (ids.has(session.id)) send(socket, { ...event, s: session.id, q: session.sequence });
    }
  };

  /** Forgets a terminal and tells whoever watches it why. The caller ends its process. */
  const remove = (session, code, message) => {
    sessions.delete(session.id);
    for (const [socket, ids] of attachments) {
      if (ids.delete(session.id)) send(socket, { t: 'error', s: session.id, code, message, fatal: true });
    }
  };

  const onOutput = (session, data) => {
    const theme = consumeTerminalThemeQueries(session.pendingThemeControlSequence, data, {
      themeMode: session.themeMode,
      background: session.terminalBackground,
      foreground: session.terminalForeground,
      modeEnabled: session.themeModeEnabled,
    });
    const history = sanitizeTerminalHistoryChunk(session.pendingHistoryControlSequence, data);
    session.pendingThemeControlSequence = theme.pending;
    session.themeModeEnabled = theme.modeEnabled;
    session.pendingHistoryControlSequence = history.pending;
    session.history = trimHistory(session.history + history.visible);
    session.lastActivity = Date.now();
    publish(session, { t: 'output', d: data, ...(history.visible !== data ? { r: history.visible } : {}) });
    for (const response of theme.responses) session.process.write(response);
  };

  const onExit = (session, { exitCode, signal }) => {
    session.status = 'exited';
    session.exitCode = Number.isInteger(exitCode) ? exitCode : null;
    session.signal = Number.isInteger(signal) ? signal : null;
    session.process = null;
    publish(session, { t: 'exit', exitCode: session.exitCode, signal: session.signal });
  };

  const applyAppearance = (session, { themeMode, terminalBackground, terminalForeground }) => {
    const before = [session.themeMode, session.terminalBackground, session.terminalForeground].join();
    if (themeMode === 'light' || themeMode === 'dark') session.themeMode = themeMode;
    if (typeof terminalBackground === 'string') session.terminalBackground = terminalBackground;
    if (typeof terminalForeground === 'string') session.terminalForeground = terminalForeground;
    const changed = before !== [session.themeMode, session.terminalBackground, session.terminalForeground].join();
    if (changed && session.themeModeEnabled) session.process?.write(terminalThemeModeReport(session.themeMode));
  };

  /** Starts a process for `session` in place of the one it has, which keeps running when this throws. */
  const startProcess = async (session, { cwd, cols, rows, themeMode, terminalBackground, terminalForeground, shell, loginShell }) => {
    if (typeof cwd !== 'string' || !cwd.trim()) throw new Error('cwd is required');
    if (!(await fs.promises.stat(cwd).catch(() => null))?.isDirectory()) throw new Error('Invalid working directory');
    checkSize(cols, rows);
    if (typeof loginShell !== 'boolean') throw new Error('Invalid terminal login mode');
    const { process: pty, backend, shellId } = await spawnPty({ cwd, cols, rows, themeMode, shell, loginShell });
    Object.assign(session, {
      cwd, cols, rows, backend, shellId, process: pty, status: 'running', exitCode: null, signal: null,
      history: '', pendingHistoryControlSequence: '', pendingThemeControlSequence: '', themeModeEnabled: false,
      themeMode: themeMode === 'light' ? 'light' : 'dark', terminalBackground, terminalForeground,
      lastActivity: Date.now(),
    });
    // A replaced process may still print or end; that is no longer this terminal's.
    pty.onData((data) => { if (session.process === pty) onOutput(session, data); });
    pty.onExit((exit) => { if (session.process === pty) onExit(session, exit); });
  };

  const createSession = async ({ sessionId, cwd, cols = 80, rows = 24, shell = 'auto', loginShell = false, ...appearance }) => {
    const normalizedShell = normalizeTerminalShell(shell);
    if (!normalizedShell) throw new Error('Invalid terminal shell');
    if (typeof cwd !== 'string') throw new Error('cwd is required');
    const id = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : randomUUID();
    if (id.length > 128) throw new Error('Invalid terminal session id');

    const existing = sessions.get(id);
    const pending = pendingCreates.get(id);
    const running = existing?.status === 'running' ? existing : pending;
    if (running) {
      if (path.resolve(running.cwd) !== path.resolve(cwd)) throw new Error('Terminal session belongs to a different working directory');
      if (pending && pending.shell !== normalizedShell) throw new Error('Terminal session is already being created with a different shell');
      if (pending && pending.loginShell !== loginShell) throw new Error('Terminal session is already being created with a different login mode');
      const session = pending ? await pending.promise : existing;
      applyAppearance(session, appearance);
      return session;
    }

    if (!existing && sessions.size + pendingCreates.size >= MAX_SESSIONS) throw httpError(429, 'Maximum terminal sessions reached');
    const session = existing ?? { id, sequence: 0 };
    const promise = startProcess(session, { ...appearance, cwd, cols, rows, shell: normalizedShell, loginShell })
      .then(() => { sessions.set(id, session); return session; })
      .finally(() => pendingCreates.delete(id));
    pendingCreates.set(id, { cwd, shell: normalizedShell, loginShell, promise });
    return promise;
  };

  const restartSession = (session, requested) => {
    const previous = pendingRestarts.get(session.id) ?? Promise.resolve();
    const restart = previous.catch(() => {}).then(async () => {
      const oldProcess = session.process;
      const { cwd, cols, rows, themeMode, terminalBackground, terminalForeground } = session;
      const kept = { cwd, cols, rows, themeMode, terminalBackground, terminalForeground, shell: 'auto', loginShell: false };
      const given = Object.fromEntries(Object.entries(requested).filter(([, value]) => value != null));
      await startProcess(session, { ...kept, ...given });
      void terminate(oldProcess);
      if (sessions.get(session.id) !== session) {
        terminate(session.process, { force: true });
        throw new Error('Terminal was closed while it restarted');
      }
      publish(session, { t: 'restarted', history: '' });
      return { sessionId: session.id, cols: session.cols, rows: session.rows, status: session.status };
    }).finally(() => { if (pendingRestarts.get(session.id) === restart) pendingRestarts.delete(session.id); });
    pendingRestarts.set(session.id, restart);
    return restart;
  };

  const onFrame = (socket, raw, isBinary) => {
    const refuse = (code, message, { s, fatal = false } = {}) => send(socket, { t: 'error', s, code, message, fatal });
    if (!isBinary) return refuse('BAD_FRAME', 'Binary control frame required');
    const message = readTerminalWsControlFrame(raw);
    if (message?.v !== 3 || typeof message.t !== 'string') return refuse('BAD_FRAME', 'Invalid terminal frame');
    if (message.t === 'ping') return send(socket, { t: 'pong' });
    if (message.t === 'hello') return;
    const s = message.s;
    if (typeof s !== 'string' || !s) return refuse('BAD_FRAME', 'Session id required');
    if (message.t === 'detach') return void attachments.get(socket).delete(s);
    const session = sessions.get(s);
    if (!session) return refuse('SESSION_NOT_FOUND', 'Terminal session not found', { s, fatal: true });
    if (message.t === 'attach') {
      attachments.get(socket).add(s);
      send(socket, {
        t: 'snapshot', s, q: session.sequence, history: session.history,
        status: session.status, exitCode: session.exitCode, signal: session.signal,
        runtime: RUNTIME, ptyBackend: session.backend,
      });
    } else if (message.t === 'write') {
      if (typeof message.d !== 'string' || !message.d || message.d.length > MAX_INPUT_CHARS) return refuse('BAD_INPUT', 'Invalid terminal input', { s });
      if (!session.process) return refuse('NOT_RUNNING', 'Terminal is not running', { s });
      try {
        session.process.write(message.d);
        session.lastActivity = Date.now();
      } catch {
        refuse('WRITE_FAILED', 'Failed to write to terminal', { s });
      }
    }
  };

  const webSocket = serveAuthenticatedWebSocket({
    server, path: TERMINAL_WS_PATH, maxPayload: TERMINAL_WS_MAX_PAYLOAD_BYTES, security, uiAuthController, liveRevocation,
    onConnection: (socket) => {
      attachments.set(socket, new Set());
      socket.on('close', () => attachments.delete(socket));
      socket.on('message', (raw, isBinary) => onFrame(socket, raw, isBinary));
      send(socket, { t: 'hello' });
    },
  });

  const answer = (run, failureStatus = 400) => async (req, res) => {
    try {
      res.json(await run(req));
    } catch (error) {
      res.status(error.status ?? failureStatus).json({ error: error.message });
    }
  };
  const answerFor = (run, failureStatus) => answer((req) => {
    const session = sessions.get(req.params.sessionId);
    if (!session) throw httpError(404, 'Terminal session not found');
    return run(session, req.body ?? {});
  }, failureStatus);

  app.get('/api/terminal/shells', answer(async () => (
    (await shellResolver.list()).map(({ id, name, supportsLogin }) => ({ id, name, supportsLogin }))
  ), 500));
  app.post('/api/terminal/create', answer(async (req) => {
    const { id, cols, rows, status } = await createSession(req.body ?? {});
    return { sessionId: id, cols, rows, status };
  }));
  app.get('/api/terminal/:sessionId/prompt', answerFor(async (session) => ({ atPrompt: await isShellInFront(session.process?.pid, session.shellId) }), 500));
  app.post('/api/terminal/:sessionId/resize', answerFor((session, { cols, rows }) => {
    checkSize(cols, rows);
    session.process?.resize(cols, rows);
    Object.assign(session, { cols, rows });
    return { success: true, cols, rows };
  }, 500));
  app.post('/api/terminal/:sessionId/appearance', answerFor((session, appearance) => {
    applyAppearance(session, appearance);
    return { success: true };
  }));
  app.post('/api/terminal/:sessionId/restart', answerFor(restartSession));
  app.delete('/api/terminal/:sessionId', answerFor(async (session) => {
    remove(session, 'CLOSED', 'Terminal closed');
    await terminate(session.process);
    return { success: true };
  }));
  app.post('/api/terminal/force-kill', answer((req) => {
    const { sessionId, cwd } = req.body ?? {};
    const doomed = [...sessions.values()].filter((session) => (sessionId ? session.id === sessionId : !cwd || session.cwd === cwd));
    for (const session of doomed) {
      remove(session, 'KILLED', 'Terminal was killed');
      terminate(session.process, { force: true });
    }
    return { success: true, killedCount: doomed.length, killedSessionIds: doomed.map(({ id }) => id) };
  }));

  const idleSweep = setInterval(() => {
    for (const session of sessions.values()) {
      const watched = [...attachments.values()].some((ids) => ids.has(session.id));
      if (watched || Date.now() - session.lastActivity <= IDLE_TIMEOUT_MS) continue;
      remove(session, 'IDLE_TIMEOUT', 'Terminal expired after being idle');
      terminate(session.process, { force: true });
    }
  }, IDLE_SWEEP_MS);

  const shutdown = async () => {
    clearInterval(idleSweep);
    await Promise.allSettled([...pendingCreates.values()].map(({ promise }) => promise).concat([...pendingRestarts.values()]));
    for (const session of sessions.values()) terminate(session.process, { force: true });
    sessions.clear();
    await Promise.allSettled([...pendingTerminations]);
    await webSocket.close();
  };
  return { shutdown };
}
