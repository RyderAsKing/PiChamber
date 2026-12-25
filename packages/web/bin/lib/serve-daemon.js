import fs from 'fs';
import { getLogFilePath } from './cli-paths.js';
import { openLogFile } from './cli-log-files.js';
import { buildServerEnv } from './cli-instance-auth.js';
import { isProcessRunning, terminateProcessTree, writeRunFiles } from './cli-process.js';

const READY_TIMEOUT_MS = 30_000;

/** Waits for the message a server sends once it listens. */
const waitUntilReady = (child) => new Promise((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error(`PiChamber daemon did not report ready within ${READY_TIMEOUT_MS / 1000}s`)), READY_TIMEOUT_MS);
  const settle = (finish, value) => {
    clearTimeout(timeout);
    finish(value);
  };
  child.on('message', (message) => {
    if (message?.type === 'pichamber:ready' && typeof message.port === 'number') settle(resolve, message);
  });
  child.on('error', (error) => settle(reject, error));
  child.on('exit', (code, signal) => {
    settle(reject, new Error(`PiChamber daemon exited before reporting ready ${signal ? `(${signal})` : `(code ${code ?? 'unknown'})`}`));
  });
});

/** Starts the server as its own process and returns its `{ port, pid }` once it listens. */
export async function serveInBackground(server, { serverPath, executable, spawnFn, notify }) {
  const { port, host, auth, apiOnly, publicUrl } = server;
  const logPath = getLogFilePath(port || 'auto');
  const logFd = openLogFile(logPath);
  const child = spawnFn(executable, [serverPath, '--port', String(port), '--host', host, ...(apiOnly ? ['--api-only'] : [])], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', logFd, logFd, 'ipc'],
    env: {
      ...buildServerEnv(process.env, auth),
      PICHAMBER_PORT: String(port),
      PICHAMBER_RUNTIME: 'web',
      PICHAMBER_HOST: host,
      ...(apiOnly ? { PICHAMBER_API_ONLY: 'true' } : {}),
      ...(publicUrl ? { PICHAMBER_PUBLIC_URL: publicUrl } : {}),
    },
  });
  child.unref();
  fs.closeSync(logFd);

  let ready;
  try {
    ready = await waitUntilReady(child);
  } catch (error) {
    await terminateProcessTree(child.pid, { gracefulMs: 1500, forceMs: 1500 });
    throw error;
  }
  if (child.connected) child.disconnect();
  if (!isProcessRunning(child.pid)) throw new Error('Failed to start server in daemon mode');

  const startedLogPath = getLogFilePath(ready.port);
  if (logPath !== startedLogPath && !fs.existsSync(startedLogPath)) {
    try {
      fs.renameSync(logPath, startedLogPath);
    } catch {
      // Windows keeps an open log where it is.
    }
  }
  writeRunFiles(ready.port, child.pid, { ...server, ...auth, launchMode: 'daemon', profileKey: ready.profileKey }, notify);
  return { port: ready.port, pid: child.pid };
}
