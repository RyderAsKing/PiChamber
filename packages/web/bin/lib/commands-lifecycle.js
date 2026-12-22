import { isPortAvailable } from './cli-ports.js';
import {
  discoverLifecycleInstances,
  discoverUnconfirmedRegistryInstanceOnPort,
  getRelaunchOptions,
  stopServer,
} from './cli-lifecycle.js';
import { isProcessRunning, removeRunFiles, terminateProcessTree } from './cli-process.js';
import {
  PromptCancelled,
  ask,
  intro,
  outro,
  confirm,
  canPrompt,
  isJsonMode,
  isQuietMode,
  shouldRenderHumanOutput,
  startStep,
  printJson,
  logStatus,
} from '../cli-output.js';

const RESTART_PAUSE_MS = 500;

const desktopManagedMessage = (port, action) => ({
  level: 'warning',
  code: 'DESKTOP_MANAGED_PORT',
  message: `Port ${port} is managed by PiChamber Desktop and cannot be ${action} with this command.`,
});

/** Stops one server. Returns its entry in the results, and a message when there is more to say. */
async function stopInstance(instance, options) {
  const { port, pid, source } = instance;
  if (instance.runtime === 'desktop') {
    const message = desktopManagedMessage(port, 'stopped');
    if (shouldRenderHumanOutput(options)) logStatus('warning', message.message);
    return { result: { port, runtime: 'desktop', stopped: false, reason: 'desktop-managed' }, message };
  }

  const step = startStep(options, `Stopping PiChamber on port ${port}...`);
  const failed = { level: 'error', code: 'STOP_FAILED', message: `Could not stop PiChamber ${source === 'probe' ? `on port ${port}` : `PID ${pid}`}.` };

  // The CLI has no pid of its own for this one, so the port tells.
  if (source === 'probe') {
    const { requested } = await stopServer(instance, options.host);
    const entry = { port, runtime: 'unmanaged' };
    if (await isPortAvailable(port, options.host)) {
      step.done(`Stopped PiChamber on port ${port}`);
      return { result: { ...entry, stopped: true } };
    }
    if (requested) {
      const message = `Shutdown was requested for port ${port}, but the port is still occupied.`;
      step.fail(message);
      return { result: { ...entry, stopped: false, reason: 'shutdown-requested-port-busy' }, message: { level: 'warning', code: 'SHUTDOWN_PARTIAL', message } };
    }
    step.fail(failed.message);
    return { result: { ...entry, stopped: false, reason: 'stop-failed' }, message: failed };
  }

  // One that does not answer cannot be asked to shut down.
  const isUnconfirmed = source === 'registry-unconfirmed';
  const { stopped } = isUnconfirmed ? { stopped: await terminateProcessTree(pid) } : await stopServer(instance, instance.host || options.host);
  const entry = { port, pid, ...(isUnconfirmed ? { runtime: 'unconfirmed' } : {}) };
  if (stopped || !isProcessRunning(pid)) {
    removeRunFiles(instance);
    step.done(`Stopped PiChamber on port ${port}`);
    return { result: { ...entry, stopped: true } };
  }
  step.fail(failed.message);
  return isUnconfirmed
    ? { result: { ...entry, stopped: false, reason: 'stop-failed' }, message: failed }
    : { result: { ...entry, stopped: false, reason: `Timed out stopping pid ${pid}` } };
}

/** `silent` prints nothing at all, for a restart. */
async function stopCommand(options) {
  const human = shouldRenderHumanOutput(options);
  if (human) intro('PiChamber Stop');

  let instances = await discoverLifecycleInstances(options);
  if (!options.explicitPort && instances.length > 1 && !options.force && canPrompt(options)) {
    const approved = await ask(confirm({ message: `Stop all ${instances.length} PiChamber instances?`, initialValue: false }), 'Stop cancelled.');
    if (!approved) throw new PromptCancelled('Stop cancelled.');
  }
  if (options.explicitPort && instances.length === 0) {
    instances = [await discoverUnconfirmedRegistryInstanceOnPort(options.port, options)].filter(Boolean);
  }

  const results = [];
  const messages = [];
  let hasFailed = false;
  for (const instance of instances) {
    const { result, message } = await stopInstance(instance, options);
    results.push(result);
    if (message) messages.push(message);
    hasFailed ||= !result.stopped;
  }
  if (instances.length === 0) {
    if (options.explicitPort) results.push({ port: options.port, stopped: false, reason: 'not-found' });
    if (human) logStatus('info', options.explicitPort ? `no PiChamber instance found on port ${options.port}` : 'No running PiChamber instances found');
  }

  const stoppedCount = results.filter((entry) => entry.stopped).length;
  if (options.silent) return;
  if (isJsonMode(options)) {
    printJson({
      ...(hasFailed && messages.length === 0 ? { status: 'warning' } : {}),
      stoppedCount,
      results,
      ...(messages.length > 0 ? { messages } : {}),
    });
  } else if (isQuietMode(options)) {
    if (results.length === 0) process.stdout.write('none\n');
    for (const { port, stopped, reason } of results) {
      if (stopped) process.stdout.write(`stopped ${port}\n`);
      else process.stderr.write(`failed ${port} ${reason}\n`);
    }
  } else {
    outro(instances.length === 0 ? 'nothing to stop' : `${stoppedCount} of ${instances.length} instance(s) stopped`);
  }
}

async function restartCommand(options, { stop, serve }) {
  const human = shouldRenderHumanOutput(options);
  if (human) intro('PiChamber Restart');
  const finish = (results, ending, messages) => {
    const restartedCount = results.filter((entry) => entry.ok).length;
    if (isJsonMode(options)) printJson({ restartedCount, results, ...(messages ? { messages } : {}) });
    else if (human) outro(ending);
    else process.stdout.write(`restarted ${restartedCount}\n`);
  };

  const instances = await discoverLifecycleInstances(options);
  if (instances.length === 0) {
    if (human) logStatus('info', 'No running PiChamber instances to restart');
    finish([], 'nothing to restart');
    return;
  }

  const results = [];
  for (const instance of instances) {
    const { port, launchMode } = instance;
    if (instance.runtime === 'desktop') {
      const message = desktopManagedMessage(port, 'restarted');
      if (human) logStatus('warning', message.message);
      finish([{ fromPort: port, runtime: 'desktop', ok: false, reason: 'desktop-managed' }], 'no changes applied', [message]);
      return;
    }

    // Its process manager, such as systemd or Docker, starts a foreground
    // server again with its own settings once it has stopped.
    const isForeground = launchMode === 'foreground';
    const relaunch = isForeground ? null : getRelaunchOptions(instance, options);
    const step = startStep(options, `Restarting PiChamber on port ${port}...`);
    try {
      await stop({ explicitPort: true, port, host: relaunch?.host ?? instance.host ?? options.host, quiet: true, silent: true });
      if (isForeground) {
        results.push({ fromPort: port, toPort: port, launchMode, ok: true });
        step.done(`Stopped foreground instance on port ${port} (process manager will restart)`);
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, RESTART_PAUSE_MS));
      const toPort = await serve(relaunch);
      results.push({ fromPort: port, toPort, launchMode, ok: true });
      step.done(`Restarted PiChamber on port ${toPort}`);
    } catch (error) {
      step.fail(`Failed to restart PiChamber on port ${port}`);
      throw error;
    }
  }
  finish(results, `${instances.length} instance(s) restarted`);
}

function createLifecycleCommands({ serveCommand, stop = stopCommand }) {
  return {
    stop,
    restart: (options) => restartCommand(options, { stop, serve: serveCommand }),
  };
}

export { createLifecycleCommands };
