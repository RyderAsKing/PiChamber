import { spawn } from 'node:child_process';

/** Start a program that outlives the app; rejects when it cannot be started. */
export const launchDetached = (program, args, options = {}) => new Promise((resolve, reject) => {
  const child = spawn(program, args, { detached: true, stdio: 'ignore', ...options });
  child.once('error', reject);
  child.once('spawn', () => {
    child.unref();
    resolve();
  });
});
