import { EXIT_CODE } from './cli-errors.js';
import { discoverRunningInstances, getRelaunchOptions, stopServer as stopRunningServer } from './cli-lifecycle.js';
import { removeRunFiles } from './cli-process.js';
import {
  isUserStartupServiceActive as isServiceActive,
  restartUserStartupService as restartService,
} from './cli-startup.js';
import { createUpdateJobStore } from '../../server/lib/updates/job-store.js';
import { createPiUiSettingsStore } from '../../server/lib/pi/ui-settings-store.js';
import {
  PromptCancelled,
  ask,
  intro,
  outro,
  confirm,
  canPrompt,
  shouldRenderHumanOutput,
  startStep,
  printResult,
  logStatus,
} from '../cli-output.js';

const errorText = (error) => (error instanceof Error ? error.message : String(error));

const readConfiguredChannel = async () => (await createPiUiSettingsStore().read()).serverUpdateChannel;

function createUpdateCommand({
  serveCommand,
  loadPackageManager = () => import('../../server/lib/updates/index.js'),
  isUserStartupServiceActive = isServiceActive,
  restartUserStartupService = restartService,
  discoverInstances = discoverRunningInstances,
  stopServer = stopRunningServer,
  createJobs = createUpdateJobStore,
  readServerUpdateChannel = readConfiguredChannel,
}) {
  /** Restarts one server on the new version. Returns its entry in the results. */
  const restartInstance = async (instance) => {
    const { port } = instance;
    const failed = (reason) => ({ port, ok: false, reason });
    if (instance.launchMode === 'foreground') return failed('foreground-restart-required');
    let relaunch;
    try {
      relaunch = getRelaunchOptions(instance);
    } catch (error) {
      // Left running rather than restarted open to others.
      return failed(error.exitCode === EXIT_CODE.AUTH_CONFIG_ERROR ? 'ui-password-unavailable' : errorText(error));
    }
    try {
      const { stopped } = await stopServer(instance, instance.host);
      if (!stopped) return failed('stop-failed');
      removeRunFiles(instance);
      return { port, restartedPort: await serveCommand(relaunch), ok: true };
    } catch (error) {
      return failed(errorText(error));
    }
  };

  /** Runs the update. `job.write` records its progress, once `job.id` names the job. */
  const runUpdate = async (options, jobs, job) => {
    const human = shouldRenderHumanOutput(options);
    const packages = await loadPackageManager();
    const currentVersion = packages.getCurrentVersion();
    const claimed = options.updateWorker ? await jobs.read(job.id) : null;
    if (options.updateWorker && !claimed?.targetVersion) throw new Error('The persisted update job is unavailable.');
    const channel = packages.normalizeServerUpdateChannel(claimed ? claimed.channel : options.channel ?? await readServerUpdateChannel());

    if (human) intro('PiChamber Update');
    const step = startStep(options, `Checking for updates to ${currentVersion}...`);
    /** Prints how the command ended. The step's line, `done`, says what happened to a person. */
    const finish = ({ json, quiet, ending, done, fail }) => {
      if (done) step.done(done);
      else if (fail) step.fail(fail);
      else step.clear();
      printResult(options, { json, quiet, human: () => outro(ending) });
    };

    const update = claimed
      ? { available: claimed.targetVersion !== currentVersion, version: claimed.targetVersion }
      : await packages.checkForUpdates({ channel });
    if (update.error) {
      step.fail('Update check failed');
      throw new Error(update.error);
    }
    if (!update.available) {
      const latestVersion = update.version || currentVersion;
      await job.write({ state: 'complete', currentVersion, targetVersion: latestVersion });
      finish({
        json: { currentVersion, latestVersion, channel, updated: false },
        quiet: `up-to-date ${currentVersion}`,
        done: 'Already up to date',
        ending: 'no update needed',
      });
      return undefined;
    }

    const capability = await packages.getUpdateCapability();
    if (!capability.supported) {
      if (!options.json) {
        step.fail('This deployment requires a manual update');
        throw new Error(capability.error);
      }
      await job.write({ state: 'failed', error: capability.error });
      finish({
        json: {
          status: 'error',
          currentVersion,
          latestVersion: update.version || 'latest',
          updated: false,
          code: capability.code,
          error: capability.error,
          channel,
        },
      });
      return { exitCode: EXIT_CODE.GENERAL_ERROR };
    }
    const { packageManager } = capability;
    const latestVersion = update.version;
    if (!latestVersion) throw new Error('Update target version is unavailable.');

    const isService = isUserStartupServiceActive();
    const instances = isService ? [] : await discoverInstances();
    if (canPrompt(options) && !options.yes) {
      step.clear();
      logStatus('info', 'Review update', [
        `Version: ${currentVersion} -> ${latestVersion}`,
        `Channel: ${channel}`,
        `Package manager: ${packageManager}`,
        `Restart: ${isService ? 'startup service' : `${instances.length} running instance(s)`}`,
      ].join('\n'));
      const approved = await ask(confirm({ message: `Install PiChamber ${latestVersion}?`, initialValue: true }), 'Update cancelled.');
      if (!approved) throw new PromptCancelled('Update cancelled.');
    }

    const newJob = { previousVersion: currentVersion, targetVersion: latestVersion, packageManager, channel };
    const reportExisting = (existing) => finish({
      json: {
        status: 'in-progress',
        updated: false,
        jobId: existing.id,
        previousVersion: existing.previousVersion || currentVersion,
        latestVersion: existing.targetVersion || latestVersion,
        channel: existing.channel || channel,
      },
      quiet: `update-in-progress job:${existing.id}`,
      done: 'Another PiChamber update is already in progress',
      ending: 'update already running',
    });

    // The service ends every process in it, this one too, when it restarts.
    if (packages.isInsidePiChamberSystemdService() && !options.updateWorker) {
      const { success, existing, jobId, error, ...launched } = await packages.launchUpdateCommand({ ...newJob, isSystemd: true });
      if (!success) throw new Error(error || 'Could not start the systemd update worker.');
      if (existing) {
        reportExisting({ ...launched, id: jobId, previousVersion: currentVersion });
        return undefined;
      }
      finish({
        json: { status: 'started', updated: false, jobId, previousVersion: currentVersion, latestVersion, channel },
        quiet: `update-started ${currentVersion} -> ${latestVersion} job:${jobId}`,
        done: 'systemd update worker started',
        ending: 'the server will restart when the update is installed',
      });
      return undefined;
    }

    if (!job.id) {
      const { job: current, created } = await jobs.claim(newJob);
      if (!created) {
        reportExisting(current);
        return undefined;
      }
      job.id = current.id;
    }

    step.update(`Updating ${currentVersion} -> ${latestVersion} with ${packageManager}...`);
    await job.write({ ...newJob, state: 'installing', workerPid: process.pid });
    const result = packages.executeUpdate(packageManager, { silent: !human, targetVersion: latestVersion });
    if (!result.success) {
      step.fail('Update failed');
      throw new Error(`Update failed with exit code ${result.exitCode}`);
    }

    const installedVersion = packages.getInstalledVersion(packageManager);
    await job.write({ state: 'verifying', currentVersion: installedVersion });
    const versionVerified = installedVersion === latestVersion;
    const messages = [];
    const restartResults = [];
    if (!versionVerified) {
      messages.push({
        level: 'warning',
        code: 'VERSION_MISMATCH',
        message: `Package manager completed, but this install reports ${installedVersion} instead of ${latestVersion}. Run pichamber update again or reinstall ${latestVersion} before restarting the server.`,
      });
    } else if (isService) {
      await job.write({ state: 'restarting' });
      step.update('Restarting systemd service...');
      try {
        restartUserStartupService();
      } catch (error) {
        step.fail('Startup service restart failed');
        const systemctl = process.getuid() === 0 ? 'systemctl' : 'systemctl --user';
        throw new Error(`Package updated but failed to restart pichamber.service. Run: ${systemctl} restart pichamber.service (${errorText(error)})`);
      }
    } else if (instances.length > 0) {
      await job.write({ state: 'restarting' });
      step.update(`Restarting ${instances.length} running instance(s)...`);
      for (const instance of instances) restartResults.push(await restartInstance(instance));
    }

    const restartedCount = restartResults.filter((entry) => entry.ok).length;
    const failedCount = restartResults.length - restartedCount;
    if (failedCount > 0) {
      messages.push({ level: 'warning', code: 'RESTART_PARTIAL', message: `${failedCount} running instance(s) require manual restart.` });
    }
    const isComplete = messages.length === 0;
    await job.write({
      state: isComplete ? 'complete' : 'failed',
      currentVersion: installedVersion,
      error: isComplete ? undefined : messages.map(({ message }) => message).join(' '),
    });
    if (human) {
      step.clear();
      logStatus(versionVerified ? 'success' : 'warning', `version ${currentVersion} -> ${installedVersion}`);
      for (const { code, message } of messages) logStatus('warning', `[${code}]`, message);
    }
    finish({
      json: {
        status: isComplete ? 'ok' : 'warning',
        previousVersion: currentVersion,
        currentVersion: installedVersion,
        latestVersion,
        channel,
        versionVerified,
        updated: installedVersion !== currentVersion || versionVerified,
        packageManager,
        restartedCount,
        startupServiceRestarted: versionVerified && isService,
        restartResults,
        messages,
      },
      quiet: `updated ${currentVersion} -> ${installedVersion} restarted:${restartedCount} failed:${failedCount}`,
      ending: isComplete ? 'update complete' : 'update complete with warnings',
    });
    return { exitCode: isComplete ? EXIT_CODE.SUCCESS : EXIT_CODE.GENERAL_ERROR };
  };

  return async function updateCommand(options = {}) {
    const jobs = createJobs();
    const job = {
      id: options.updateJobId,
      write: async (changes) => {
        if (job.id) await jobs.update(job.id, changes);
      },
    };
    try {
      return await runUpdate(options, jobs, job);
    } catch (error) {
      if (!(error instanceof PromptCancelled)) {
        // The update's own failure matters more than one to record it.
        await job.write({ state: 'failed', error: errorText(error) }).catch(() => {});
      }
      throw error;
    }
  };
}

export { createUpdateCommand };
