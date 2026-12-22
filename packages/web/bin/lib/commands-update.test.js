import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';

import { createUpdateJobStore } from '../../server/lib/update-job-store.js';
import { capture, useTempDataDir } from '../cli.test-kit.js';
import { createInstanceAuth } from './cli-instance-auth.js';
import { createUpdateCommand } from './commands-update.js';

const dataDir = useTempDataDir();
const jobFile = () => path.join(dataDir(), 'update-job.json');
const readJob = () => (fs.existsSync(jobFile()) ? JSON.parse(fs.readFileSync(jobFile(), 'utf8')) : null);

/**
 * Runs `pichamber update` on a machine with 1.0.0 installed and 9.9.9
 * released. `machine` changes it: `gets` is the version the install leaves,
 * `running` the servers (their run files, by pid), `stuck` a pid that will not
 * stop. `did` lists what was changed, `states` the job's states.
 */
const update = async (options = {}, machine = {}) => {
  const { gets = '9.9.9', latest = '9.9.9', installs = true, running = {}, stuck, service = false, inService = false, launched } = machine;
  const did = [];
  const states = [];
  const served = [];
  let version = '1.0.0';
  let jobWhenPrinted;
  const jobs = createUpdateJobStore({ file: jobFile() });
  const command = createUpdateCommand({
    packageManagerPath: '/fake/package-manager.js',
    importFromFilePath: async () => ({
      checkForUpdates: async ({ channel }) => {
        did.push(`check ${channel}`);
        return { available: latest !== version, version: latest };
      },
      getUpdateCapability: () => machine.capability ?? { supported: true, packageManager: 'npm' },
      executeUpdate: (packageManager, { targetVersion, silent }) => {
        did.push(`install ${targetVersion} with ${packageManager}${silent ? '' : ', showing its output'}`);
        if (installs) version = gets;
        return { success: installs, exitCode: installs ? 0 : 1 };
      },
      getCurrentVersion: () => version,
      launchUpdateCommand: async (job) => {
        did.push(`hand over ${job.targetVersion} from ${job.channel}`);
        return { success: true, jobId: 'job-1', ...launched };
      },
      normalizeServerUpdateChannel: (value) => (value === 'rc' ? 'rc' : 'stable'),
    }),
    isInsideSystemdService: () => inService,
    isUserStartupServiceActive: () => service,
    restartUserStartupService: () => { did.push('restart the service'); },
    discoverInstances: async () => Object.entries(running).map(([pid, run]) => {
      const instanceFilePath = path.join(dataDir(), `${pid}.json`);
      fs.writeFileSync(instanceFilePath, JSON.stringify(run));
      return { port: run.port, pid: Number(pid), instanceFilePath, pidFilePath: path.join(dataDir(), `${pid}.pid`) };
    }),
    requestShutdown: async () => true,
    stopProcess: async (pid) => {
      did.push(`stop ${pid}`);
      return pid !== stuck;
    },
    serveCommand: async (serveOptions) => {
      did.push(`serve ${serveOptions.port}`);
      served.push(serveOptions);
      return serveOptions.port;
    },
    claimUpdateJob: jobs.claim,
    readUpdateJob: jobs.read,
    updateUpdateJob: async (id, changes) => {
      states.push(changes.state);
      return jobs.update(id, changes);
    },
    readServerUpdateChannel: async () => machine.channel ?? 'stable',
  });
  const { result, error, stdout } = await capture(() => command({ json: true, ...options }), { onPrint: () => { jobWhenPrinted ??= readJob(); } });
  return { did, states, served, exitCode: result?.exitCode, error, printed: options.quiet ? stdout : stdout && JSON.parse(stdout), jobWhenPrinted };
};

const INSTALLED = ['check stable', 'install 9.9.9 with npm'];

test('installs the new version, then reports it once the job is done', async () => {
  const { did, printed, exitCode, states, jobWhenPrinted } = await update();
  expect(did).toEqual(INSTALLED);
  expect(printed).toMatchObject({
    status: 'ok', previousVersion: '1.0.0', currentVersion: '9.9.9', latestVersion: '9.9.9', versionVerified: true, updated: true,
  });
  expect(exitCode).toBe(0);
  expect(states).toEqual(['installing', 'verifying', 'complete']);
  expect(jobWhenPrinted).toMatchObject({ state: 'complete', currentVersion: '9.9.9' });
});

test.each([
  ['the saved channel', {}, 'rc', 'check rc'],
  ['--channel before the saved one', { channel: 'stable' }, 'rc', 'check stable'],
])('looks at %s, and does nothing when up to date', async (_name, options, channel, check) => {
  const { did, printed } = await update({ quiet: true, json: false, ...options }, { channel, latest: '1.0.0' });
  expect(did).toEqual([check]);
  expect(printed).toBe('up-to-date 1.0.0\n');
});

test('restarts the startup service instead of starting servers', async () => {
  const { did, printed } = await update({}, { service: true, running: { 101: { port: 3001 } } });
  expect(did).toEqual([...INSTALLED, 'restart the service']);
  expect(printed).toMatchObject({ startupServiceRestarted: true, restartedCount: 0 });
});

test('restarts nothing when the new version is not the one installed', async () => {
  const { did, printed, exitCode } = await update({}, { gets: '1.0.0', service: true });
  expect(did).toEqual(INSTALLED);
  expect(printed).toMatchObject({ status: 'warning', currentVersion: '1.0.0', versionVerified: false, messages: [{ code: 'VERSION_MISMATCH' }] });
  expect(exitCode).toBe(1);
  expect(readJob()).toMatchObject({ state: 'failed', currentVersion: '1.0.0' });
});

test('restarts each running server it can, with its settings, and names the others', async () => {
  const { uiPasswordVerifier } = createInstanceAuth({ uiPassword: 'update-test-pass' });
  const { did, served, printed, exitCode } = await update({}, {
    stuck: 102,
    running: {
      101: { port: 3001, apiOnly: true, hasUiPassword: true, uiPasswordVerifier },
      102: { port: 3002 },
      // Left running rather than started again without its password.
      103: { port: 3003, hasUiPassword: true },
      104: { port: 3004, launchMode: 'foreground' },
    },
  });
  expect(did).toEqual([...INSTALLED, 'stop 101', 'serve 3001', 'stop 102']);
  expect(served).toEqual([expect.objectContaining({ port: 3001, apiOnly: true, uiPasswordVerifier, uiPassword: undefined })]);
  expect(printed).toMatchObject({ status: 'warning', restartedCount: 1, messages: [{ code: 'RESTART_PARTIAL' }] });
  expect(printed.restartResults).toEqual([
    { port: 3001, restartedPort: 3001, ok: true },
    { port: 3002, ok: false, reason: 'stop-failed' },
    { port: 3003, ok: false, reason: 'ui-password-unavailable' },
    { port: 3004, ok: false, reason: 'foreground-restart-required' },
  ]);
  expect(exitCode).toBe(1);
});

test('a failed install leaves running servers alone', async () => {
  const { did, error } = await update({}, { installs: false, running: { 101: { port: 3001 } } });
  expect(did).toEqual(INSTALLED);
  expect(error.message).toBe('Update failed with exit code 1');
  expect(readJob()).toMatchObject({ state: 'failed', error: 'Update failed with exit code 1' });
});

// The service's own process would be stopped halfway.
test.each([
  ['a separate worker', {}, { status: 'started', channel: 'stable', latestVersion: '9.9.9' }],
  ['the worker already at it', { existing: true, channel: 'rc', targetVersion: '10.0.0-rc.1' }, { status: 'in-progress', channel: 'rc', latestVersion: '10.0.0-rc.1' }],
])('inside the systemd service, leaves the update to %s', async (_name, launched, expected) => {
  const { did, printed } = await update({}, { inService: true, launched });
  expect(did).toEqual(['check stable', 'hand over 9.9.9 from stable']);
  expect(printed).toMatchObject({ jobId: 'job-1', updated: false, ...expected });
});

test('reports the update that is already running instead of starting another', async () => {
  const running = { previousVersion: '0.9.0', targetVersion: '10.0.0-rc.2', channel: 'rc' };
  const { job } = await createUpdateJobStore({ file: jobFile() }).claim(running);
  const { did, printed } = await update();
  expect(did).toEqual(['check stable']);
  expect(printed).toMatchObject({ status: 'in-progress', jobId: job.id, previousVersion: '0.9.0', latestVersion: '10.0.0-rc.2', channel: 'rc' });
});

test('a worker installs the version its job names, without looking again', async () => {
  const { job } = await createUpdateJobStore({ file: jobFile() }).claim({ targetVersion: '9.9.9', channel: 'rc' });
  const worker = { updateWorker: true, updateJobId: job.id };
  const { did, states } = await update(worker, { inService: true, latest: '10.0.0' });
  expect(did).toEqual(['install 9.9.9 with npm']);
  expect(states).toEqual(['installing', 'verifying', 'complete']);
  expect(readJob()).toMatchObject({ id: job.id, channel: 'rc', state: 'complete' });

  fs.rmSync(jobFile());
  expect((await update(worker)).error.message).toBe('The persisted update job is unavailable.');
});

test.each([false, true])('a copy it cannot update is left as it is, with the reason (worker: %s)', async (updateWorker) => {
  const capability = { supported: false, code: 'DOCKER_DEPLOYMENT', error: 'Recreate the container from the newer image.' };
  const job = updateWorker ? (await createUpdateJobStore({ file: jobFile() }).claim({ targetVersion: '9.9.9' })).job : null;
  const options = { updateWorker, updateJobId: job?.id };
  const { did, printed, exitCode, jobWhenPrinted } = await update(options, { capability });
  expect(did.join()).not.toContain('install');
  expect(printed).toMatchObject({ status: 'error', updated: false, code: capability.code, error: capability.error });
  expect(exitCode).toBe(1);
  if (updateWorker) expect(jobWhenPrinted).toMatchObject({ state: 'failed', error: capability.error });
  else expect(jobWhenPrinted).toBeNull();

  if (!updateWorker) expect((await update({ json: false, quiet: true }, { capability })).error.message).toBe(capability.error);
});
