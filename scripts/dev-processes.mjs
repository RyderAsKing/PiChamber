// Runs the processes of a dev server together: when one ends, or the script is
// stopped, all of them end, along with what they started.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Development launches use their own daemon namespace so stopping a dev
// server can never terminate the installed server's daemon.
process.env.PICHAMBER_SERVER_PROFILE_KIND ??= 'dev';

const hasEnded = (child) => child.exitCode !== null || child.signalCode !== null;

const waitForExit = (child, timeoutMs) => new Promise((resolve) => {
  const timer = setTimeout(resolve, timeoutMs);
  child.once('exit', () => {
    clearTimeout(timer);
    resolve();
  });
});

/** `detached` gives each process its own group, so a signal reaches everything in it. */
export function createDevProcesses(name, { detached }) {
  const children = [];
  let stopping = false;

  const signalChild = (child, signal) => {
    try {
      if (detached) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      // It ended in the meantime.
    }
  };

  const stopChild = async (child) => {
    for (const [signal, timeoutMs] of [['SIGINT', 2500], ['SIGTERM', 2500], ['SIGKILL', 1000]]) {
      if (hasEnded(child)) return;
      signalChild(child, signal);
      await waitForExit(child, timeoutMs);
    }
  };

  const stop = async (exitCode) => {
    if (stopping) return;
    stopping = true;
    await Promise.all(children.map(stopChild));
    process.exit(exitCode);
  };

  for (const [signal, exitCode] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.on(signal, () => stop(exitCode));
  }

  return {
    isStopping: () => stopping,
    run(label, command, args, { env, cwd = repoRoot, stdio = 'inherit' } = {}) {
      const child = spawn(command, args, { cwd, stdio, env: { ...process.env, ...env }, detached });
      children.push(child);
      child.on('error', (error) => {
        console.error(`[${name}] Failed to start ${label}:`, error);
        stop(1);
      });
      child.on('exit', (code, signal) => {
        if (stopping) return;
        if (code !== 0) {
          console.error(`[${name}] ${label} exited unexpectedly (code=${code ?? 'null'} signal=${signal ?? 'none'})`);
        }
        stop(code ?? 1);
      });
      return child;
    },
  };
}
