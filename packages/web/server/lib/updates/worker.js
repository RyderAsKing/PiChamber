import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

import { isInsidePiChamberSystemdService, isRoot, runsInContainer } from './deployment.js';
import { createUpdateJobStore } from './job-store.js';
import { normalizeServerUpdateChannel } from './release-check.js';
import { PACKAGE_PATH } from './versions.js';

// All the worker needs. The server's other variables can hold its password.
const WORKER_ENV = ['HOME', 'PATH', 'PICHAMBER_DATA_DIR', 'PICHAMBER_PACKAGE_MANAGER'];

/** Starts a program that outlives this one. `onError` learns of a failure to start. */
const startDetached = (args, onError) => {
  const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.once('error', onError);
  child.unref();
};

/** Starts it outside PiChamber's own service, whose restart would end it. Returns whether systemd took it. */
const startInSystemd = (args, jobId) => {
  const { error, status } = spawnSync('systemd-run', [
    ...(isRoot() ? [] : ['--user']),
    `--unit=pichamber-update-${jobId.replaceAll('-', '')}`, '--collect', '--quiet', '--property=Type=exec',
    ...WORKER_ENV.filter((name) => process.env[name]).map((name) => `--setenv=${name}=${process.env[name]}`),
    '--', process.execPath, ...args,
  ], { stdio: 'ignore', windowsHide: true });
  return !error && status === 0;
};

/** Starts `pichamber update` in a process of its own, or joins the update that already runs. */
export const launchUpdateCommand = async ({
  previousVersion, targetVersion, packageManager, channel,
  isContainer = runsInContainer(),
  isSystemd = isInsidePiChamberSystemdService(),
  jobs = createUpdateJobStore(),
}) => {
  if (isContainer) {
    return { success: false, error: 'Docker deployments must be updated by pulling a new image and recreating the container.' };
  }
  const { job, created } = await jobs.claim({ previousVersion, targetVersion, packageManager, channel: normalizeServerUpdateChannel(channel) });
  const started = { success: true, jobId: job.id, state: job.state, channel: job.channel, targetVersion: job.targetVersion };
  if (!created) return { ...started, existing: true };

  const fail = async (error) => {
    await jobs.update(job.id, { state: 'failed', error });
    return { success: false, jobId: job.id, error };
  };
  const couldNotStart = (cause) => fail(`Could not start the updater: ${cause?.message ?? cause}`);
  const args = [path.join(PACKAGE_PATH, 'bin', 'cli.js'), 'update', '--yes', '--quiet', '--update-worker', '--update-job-id', job.id];
  try {
    if (!isSystemd) startDetached(args, (cause) => { couldNotStart(cause).catch(() => {}); });
    else if (!startInSystemd(args, job.id)) return await fail('Could not start the systemd update worker. Run: pichamber update');
    return started;
  } catch (cause) {
    return couldNotStart(cause);
  }
};
