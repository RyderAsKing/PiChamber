import { execFile } from 'node:child_process';
import fs from 'node:fs';

/**
 * The executable to run. The install location wins: a GUI install often adds
 * nothing to PATH, and an app opened from Finder has a short one.
 */
export const resolveTailscaleExecutable = ({ platform = process.platform, env = process.env, existsSync = fs.existsSync } = {}) => {
  const installed = {
    darwin: '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    win32: `${env.ProgramFiles || 'C:\\Program Files'}\\Tailscale\\tailscale.exe`,
  }[platform];
  if (installed && existsSync(installed)) return installed;
  return platform === 'win32' ? 'tailscale.exe' : 'tailscale';
};

/**
 * Runs `tailscale` and resolves to `{ ok, code, stdout, output, reason }`,
 * never rejecting. `reason` says why it is not ok: `missing` (no such
 * executable), `timeout`, `spawn` (it could not run), or `exit`. `onOutput`
 * gets everything printed so far, each time there is more.
 */
export const createTailscaleCommand = (executable) => (args, { timeoutMs, signal, onOutput } = {}) => new Promise((resolve) => {
  let output = '';
  const child = execFile(executable, args, {
    timeout: timeoutMs, killSignal: 'SIGKILL', signal, windowsHide: true,
    // The status names every device of the tailnet; Node's default ends the command at 1 MB.
    maxBuffer: Infinity,
  }, (error, stdout) => {
    let reason;
    if (error?.code === 'ENOENT') reason = 'missing';
    else if (error?.killed) reason = 'timeout';
    else if (error) reason = Number.isInteger(error.code) ? 'exit' : 'spawn';
    resolve({ ok: !error, code: error?.code ?? 0, stdout, output, reason });
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', (chunk) => {
      output += chunk;
      onOutput?.(output);
    });
  }
});
