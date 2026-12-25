import { suggestName } from './cli-args.js';
import { EXIT_CODE, TunnelCliError } from './cli-errors.js';
import { generateCompletionScript, showTunnelHelp } from './cli-help.js';
import { requestJson } from './cli-http.js';
import { discoverRunningInstances } from './cli-lifecycle.js';
import { DEFAULT_TUNNEL_PROVIDER_CAPABILITIES, formatModeRequirements } from './cli-tunnel-capabilities.js';
import { tunnelDoctorCommand } from './commands-tunnel-doctor.js';
import { tunnelProfileCommand } from './commands-tunnel-profiles.js';
import { createTunnelStartCommand } from './commands-tunnel-start.js';
import {
  PromptCancelled,
  ask,
  intro,
  outro,
  log,
  confirm,
  isJsonMode,
  isQuietMode,
  canPrompt,
  startStep,
  printJson,
  printResult,
  logStatus,
  formatProviderWithIcon,
} from '../cli-output.js';

/** The running servers a command is about: the one on --port, all of them, or the only one there is. */
async function findInstances(options, { orAll = false } = {}) {
  const running = await discoverRunningInstances();
  if (options.explicitPort && !options.all) {
    const found = running.find((entry) => entry.port === options.port);
    if (!found) throw new Error(`No running PiChamber instance found on port ${options.port}.`);
    return [found];
  }
  if (running.length === 0) throw new Error('No running PiChamber instance found. Start one with `pichamber serve`.');
  if (running.length > 1 && !options.all && !orAll) {
    const ports = running.map((entry) => entry.port).join(', ');
    throw new Error(`Multiple PiChamber instances found: ${ports}. Use --port <port> or --all.`);
  }
  return running;
}

/** Sends one tunnel request to a server. Returns `{ port, [key]: body }`, or `{ port, error }`. */
async function askInstance(port, action, key, request) {
  try {
    const { response, body } = await requestJson(port, `/api/pichamber/tunnel/${action}`, request);
    if (!response.ok) return { port, error: body?.error || `${action} ${response.status}` };
    return { port, [key]: body };
  } catch (error) {
    return { port, error: error instanceof Error ? error.message : String(error) };
  }
}

async function askInstances(entries, action, key) {
  const results = [];
  for (const entry of entries) results.push(await askInstance(entry.port, action, key));
  return results;
}

/** Prints one line per server. `quietLine` and `showResult` get the results without an error. */
function printInstanceResults(options, results, { title, quietLine, showResult }) {
  if (isJsonMode(options)) {
    printJson({ instances: results });
  } else if (isQuietMode(options)) {
    for (const result of results) {
      if (result.error) process.stderr.write(`port ${result.port} failed: ${result.error}\n`);
      else process.stdout.write(`port ${result.port} ${quietLine(result)}\n`);
    }
  } else {
    intro(title);
    for (const result of results) {
      if (result.error) logStatus('error', `port ${result.port} failed`, result.error);
      else showResult(result);
    }
    outro(`${results.length} instance(s)`);
  }
}

function providersCommand(options) {
  const providers = DEFAULT_TUNNEL_PROVIDER_CAPABILITIES;
  printResult(options, {
    json: {
      providers: providers.map((provider) => ({
        ...provider,
        modes: provider.modes.map((mode) => ({ ...mode, displayRequires: formatModeRequirements(mode) })),
      })),
      source: 'cli',
    },
    quiet: providers.flatMap(({ provider, modes }) => [
      `provider ${provider} modes ${modes.length}`,
      ...modes.map((mode) => `mode ${mode.key} requires ${formatModeRequirements(mode).replace(/,\s+/g, ',')}`),
    ]),
    human() {
      intro('Tunnel Providers');
      for (const { provider, modes } of providers) {
        log.success(`${formatProviderWithIcon(provider)} — ${modes.length} mode(s)`);
        for (const mode of modes) log.step(`${mode.key} — ${mode.label}\n  requires: ${formatModeRequirements(mode)}`);
      }
      outro(`${providers.length} provider(s)`);
    },
  });
}

async function readyCommand(options) {
  const results = await askInstances(await findInstances(options, { orAll: true }), 'check', 'result');
  const describe = ({ available, version, message }) => (available ? version || 'unknown version' : message || 'not ready');
  printInstanceResults(options, results, {
    title: 'Tunnel Ready',
    quietLine: ({ result }) => `${result.available ? 'ready' : 'not-ready'} ${result.provider} ${describe(result)}`,
    showResult: ({ port, result }) => logStatus(
      result.available ? 'success' : 'warning',
      `port ${port} provider ${formatProviderWithIcon(result.provider)}`,
      result.available ? `ready (${describe(result)})` : describe(result),
    ),
  });
}

async function statusCommand(options) {
  const results = await askInstances(await findInstances(options, { orAll: true }), 'status', 'status');
  printInstanceResults(options, results, {
    title: 'Tunnel Status',
    quietLine: ({ status }) => (
      `${status.active ? 'active' : 'inactive'} ${status.provider || 'unknown'}/${status.mode || 'unknown'} ${status.url || 'n/a'}`
    ),
    showResult: ({ port, status }) => logStatus(
      status.active ? 'success' : 'neutral',
      `port ${port} ${status.active ? 'active' : 'inactive'} (${formatProviderWithIcon(status.provider)}/${status.mode || 'unknown'})`,
      status.url || 'n/a',
    ),
  });
}

async function stopCommand(options) {
  const entries = await findInstances(options);
  if (entries.length > 1 && !options.force && canPrompt(options)) {
    const shouldStop = await ask(confirm({ message: `Stop tunnels on all ${entries.length} instances?` }), 'Tunnel stop cancelled.');
    if (!shouldStop) throw new PromptCancelled('Tunnel stop cancelled.');
  }

  const results = [];
  for (const { port } of entries) {
    const step = startStep(options, `Stopping tunnel on port ${port}...`);
    const result = await askInstance(port, 'stop', 'result', { method: 'POST' });
    if (result.error) step.fail(`Failed to stop tunnel on port ${port}`);
    else step.done(`Stopped tunnel on port ${port}`);
    results.push(result);
  }
  printInstanceResults(options, results, {
    title: 'Tunnel Stop',
    quietLine: () => 'stopped',
    showResult: ({ port, result }) => logStatus(
      'success',
      `port ${port} stopped`,
      `revoked ${result.revokedBootstrapCount || 0}, invalidated ${result.invalidatedSessionCount || 0}`,
    ),
  });
}

function completionCommand(shell) {
  const script = generateCompletionScript(shell);
  if (!script) throw new TunnelCliError(`Unsupported shell '${shell}'. Supported: bash, zsh, fish.`, EXIT_CODE.USAGE_ERROR);
  process.stdout.write(script);
}

export function createTunnelCommand({ serveCommand, stopCommand: stopServerCommand }) {
  const subcommands = {
    help: showTunnelHelp,
    providers: providersCommand,
    ready: readyCommand,
    doctor: tunnelDoctorCommand,
    status: statusCommand,
    start: createTunnelStartCommand({ serveCommand, stopCommand: stopServerCommand }),
    stop: stopCommand,
    profile: tunnelProfileCommand,
    completion: (_options, shell) => completionCommand(shell || 'bash'),
  };
  return async (options, name, action) => {
    if (!Object.hasOwn(subcommands, name)) {
      throw new TunnelCliError(
        `Unknown tunnel subcommand '${name}'.${suggestName(name, Object.keys(subcommands))} Use 'pichamber tunnel help'.`,
        EXIT_CODE.USAGE_ERROR,
      );
    }
    await subcommands[name](options, action);
  };
}
