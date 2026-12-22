import fs from 'fs';
import os from 'os';
import path from 'path';
import { EXIT_CODE, TunnelCliError } from './cli-errors.js';
import { findClosestMatch, generateCompletionScript, showTunnelHelp } from './cli-args.js';
import { requestJson, fetchSystemInfoFromPort, waitForServerHealth } from './cli-http.js';
import {
  discoverRunningInstances,
  getLatestInstance,
  inspectTunnelAttachability,
  isDesktopRuntimeForPort,
  resolveDoctorPorts,
} from './cli-lifecycle.js';
import {
  ensureTunnelProfilesMigrated,
  findProfile,
  formatProfileTokenStatus,
  lowerTrimmed,
  redactProfileForOutput,
  resolveProfileByName,
  resolveToken,
  saveProfile,
  suggestProfileNameFromHostname,
  trimmed,
  writeTunnelProfilesToDisk,
} from './cli-tunnel-profiles.js';
import {
  buildTunnelProfileAddCommand,
  buildTunnelStartReplayCommand,
  resolveTunnelTtlOverrides,
} from './cli-tunnel-utils.js';
import { DEFAULT_TUNNEL_PROVIDER_CAPABILITIES } from './cli-tunnel-capabilities.js';
import { assertSafeBrowserPort, buildLocalUrl, isUnsafeBrowserPort } from './cli-network.js';
import {
  readLastManagedLocalConfigPath,
  writeLastManagedLocalConfigPath,
} from './cli-paths.js';
import {
  PromptCancelled,
  ask,
  intro as clackIntro,
  outro as clackOutro,
  log as clackLog,
  box as clackBox,
  confirm as clackConfirm,
  select as clackSelect,
  text as clackText,
  password as clackPassword,
  cancel as clackCancel,
  isJsonMode,
  isQuietMode,
  shouldRenderHumanOutput,
  canPrompt,
  createSpinner,
  createProgress,
  printJson,
  logStatus,
  formatProviderWithIcon as clackFormatProviderWithIcon,
} from '../cli-output.js';

const NO_RUNNING_INSTANCE = 'No running PiChamber instance found. Start one with `pichamber serve`.';
const HEALTH_WAIT_SECONDS = 60;

function getDefaultCloudflaredConfigPath() {
  return path.join(os.homedir(), '.cloudflared', 'config.yml');
}

function isReadableRegularFile(filePath) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    return false;
  }
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function displayTunnelQrCode(url) {
  try {
    const qrcode = await import('qrcode-terminal');
    console.log('\n📱 Scan this QR code to access the tunnel:\n');
    qrcode.default.generate(url, { small: true });
    console.log('');
  } catch (error) {
    console.warn(`Warning: Could not generate QR code: ${error.message}`);
  }
}

const QUICK_TUNNEL_REMOVED_MESSAGE = 'Quick tunnels were removed because their URL changed on every restart. Use `pichamber pair --tailscale [--public]` or `pichamber tunnel start --mode managed-remote --token-file <path> --hostname <host>`.';
const TUNNEL_MODE_REQUIRED_MESSAGE = 'A tunnel mode is required: --mode managed-remote or --mode managed-local. Quick tunnels were removed; use `pichamber pair --tailscale [--public]` or `pichamber tunnel profile add --mode managed-remote --name <name> --hostname <host> --token-file <path>`.';

function throwQuickTunnelRemoved() {
  const error = new TunnelCliError(QUICK_TUNNEL_REMOVED_MESSAGE, EXIT_CODE.USAGE_ERROR);
  error.code = 'quick_tunnel_removed';
  throw error;
}

function throwTunnelModeRequired() {
  const error = new TunnelCliError(TUNNEL_MODE_REQUIRED_MESSAGE, EXIT_CODE.USAGE_ERROR);
  error.code = 'tunnel_mode_required';
  throw error;
}

function isTruthyEnv(value) {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return false;
  return normalized !== '0' && normalized !== 'false' && normalized !== 'no';
}

function shouldDisplayTunnelQr(options) {
  if (options?.json) return false;
  if (options?.quiet) return false;
  if (options?.explicitQr === true) return options.qr === true;
  if (!process.stdout?.isTTY) return false;
  return !isTruthyEnv(process.env.CI);
}


/** What keeps each tunnel mode from starting with these options, as `[{ mode, ready, blockers }]`. */
function checkTunnelModes(options, profiles) {
  const wanted = lowerTrimmed(options.mode);
  const hasProfile = profiles.some((entry) => entry.mode === 'managed-remote');
  const hasHostname = trimmed(options.hostname);
  const configPath = options.configPath || getDefaultCloudflaredConfigPath();
  const blockers = {
    'managed-remote': hasProfile ? [] : [
      ...(hasHostname ? [] : ['No hostname. Pass --hostname <host> or save a tunnel profile.']),
      ...(resolveToken(options) ? [] : ['No token. Pass --token-file <path> or save a tunnel profile.']),
    ],
    'managed-local': isReadableRegularFile(configPath) ? [] : [`Config file not found: ${configPath}. Pass --config <path>.`],
  };
  return Object.entries(blockers)
    .filter(([mode]) => !wanted || mode === wanted)
    .map(([mode, found]) => ({ mode, ready: found.length === 0, blockers: found }));
}

async function doctorCommand(options, { boldText }) {
  const spinner = createSpinner(options);
  spinner?.start('Running tunnel diagnostics...');

  const provider = lowerTrimmed(options.provider);
  let profiles = loadProfiles(options);
  if (options.profile) {
    const { profile, error } = resolveProfileByName(profiles, options.profile, provider);
    if (!profile) throw new Error(error);
    profiles = [profile];
  } else if (provider) {
    profiles = profiles.filter((entry) => entry.provider === provider);
  }
  const modes = checkTunnelModes(options, profiles);

  const ports = await resolveDoctorPorts(options);
  const cliPorts = ports.filter((entry) => entry.kind === 'cli');
  let check = null;
  let doctorError = null;
  for (const { port } of cliPorts) {
    try {
      const { response, body } = await requestJson(port, '/api/pichamber/tunnel/check', { timeoutMs: 10000 });
      if (response.ok && typeof body?.available === 'boolean') {
        check = body;
        break;
      }
      doctorError ??= `port ${port}: ${body?.error || `check ${response.status}`}`;
    } catch (error) {
      doctorError ??= `port ${port}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  if (check) doctorError = null;
  spinner?.clear();

  if (isJsonMode(options)) {
    printJson({
      ports: ports.map(({ port, kind }) => ({ port, type: kind === 'cli' ? 'cli' : 'desktop', available: kind === 'cli' })),
      provider: check ? {
        id: check.provider,
        checks: [{ id: 'dependency', label: check.dependency, status: check.available ? 'pass' : 'fail', detail: check.available ? check.version : check.message }],
      } : null,
      modes: check ? modes : [],
      error: doctorError || undefined,
    });
    return;
  }

  if (isQuietMode(options)) {
    process.stdout.write(`cli-ports ${cliPorts.map((entry) => entry.port).join(',') || 'none'}\n`);
    if (doctorError) {
      process.stderr.write(`doctor-error ${doctorError}\n`);
      return;
    }
    if (!check) {
      process.stdout.write('doctor unavailable\n');
      return;
    }
    process.stdout.write(`provider ${check.provider}\n`);
    if (!check.available) process.stdout.write(`blocker ${check.provider} ${check.message}\n`);
    for (const { mode, ready, blockers } of modes) {
      process.stdout.write(ready ? `mode ${mode} ready\n` : `mode ${mode} not-ready ${blockers.length}\n`);
      for (const blocker of blockers) process.stdout.write(`blocker ${mode} ${blocker}\n`);
    }
    return;
  }

  clackIntro(boldText('Ports'));
  for (const { port, kind } of ports) {
    if (kind === 'cli') logStatus('success', `port ${port} — CLI (available)`);
    else logStatus('error', `port ${port} — ${kind === 'desktop' ? 'Desktop (tunneling not supported)' : 'No running instance'}`);
  }
  if (ports.some((entry) => entry.kind === 'desktop')) {
    clackLog.message('Only CLI instances (pichamber serve) support tunneling.');
  }
  if (cliPorts.length === 0) {
    logStatus('warning', ports.length === 0 ? 'No running instances found' : 'No CLI instances available for tunneling', 'Start one with `pichamber serve`.');
    clackOutro(ports.length === 0 ? 'No ports available' : 'No CLI ports available');
    return;
  }
  clackOutro(`${cliPorts.length} CLI ${cliPorts.length === 1 ? 'port' : 'ports'} available`);
  console.log('');

  if (!check) {
    clackIntro(boldText('Provider'));
    logStatus('error', 'Provider diagnostics failed', doctorError);
    clackOutro('Failed');
    return;
  }
  clackIntro(boldText(`Provider: ${clackFormatProviderWithIcon(check.provider)}`));
  if (!check.available) {
    logStatus('error', check.dependency, check.message);
    clackOutro('1 blocker — resolve before checking modes');
    return;
  }
  logStatus('success', `${check.dependency} — ${check.version}`);
  clackOutro('1 check passed');
  console.log('');

  clackIntro(boldText('Modes'));
  for (const { mode, ready, blockers } of modes) {
    logStatus(ready ? 'success' : 'error', `${mode} — ${ready ? 'Ready' : 'Not ready'}`);
    for (const blocker of blockers) clackLog.message(`  ${blocker}`);
  }
  const issues = modes.flatMap((entry) => entry.blockers).length;
  clackOutro(issues > 0 ? `Done (${issues} ${issues === 1 ? 'issue' : 'issues'})` : 'All modes ready');
}

const noInstanceOnPort = (port) => new Error(`No running PiChamber instance found on port ${port}.`);
const desktopOnPort = (port) => new Error(
  `Port ${port} is used by PiChamber Desktop app. Tunnel attach requires a CLI instance from \`pichamber serve\`.`
);

/** The running server named by --port, or the only one there is. */
async function findInstance(options) {
  const running = await discoverRunningInstances();
  if (options.explicitPort) {
    const found = running.find((entry) => entry.port === options.port);
    if (!found) throw noInstanceOnPort(options.port);
    return found;
  }
  if (running.length === 0) throw new Error(NO_RUNNING_INSTANCE);
  if (running.length > 1) {
    const ports = running.map((entry) => entry.port).join(', ');
    throw new Error(`Multiple PiChamber instances found: ${ports}. Use --port <port> or --all.`);
  }
  return running[0];
}

/** Every running server, or only the one named by --port. */
async function findInstances(options) {
  if (options.explicitPort && !options.all) return [await findInstance(options)];
  const running = await discoverRunningInstances();
  if (running.length === 0) throw new Error(NO_RUNNING_INSTANCE);
  return running;
}

/** Starts a server in the background without printing. Returns null when it cannot be found afterwards. */
async function autoStartInstance(options, serveCommand) {
  const startedPort = await serveCommand({
    ...options,
    foreground: false,
    json: false,
    quiet: true,
    suppressUnsafePortWarning: true,
    suppressUiPasswordWarning: true,
    suppressStartupSummary: true,
    suppressQuietOutput: true,
  });
  const running = await discoverRunningInstances();
  const started = options.explicitPort
    ? running.find((entry) => entry.port === options.port)
    : running.find((entry) => entry.port === startedPort) ?? getLatestInstance(running);
  return started ? { ...started, autoStarted: true } : null;
}

/** The CLI server to start a tunnel on: a running one, or a new one. The desktop app cannot hold a tunnel. */
async function resolveStartInstance(options, serveCommand) {
  const running = await discoverRunningInstances();

  if (options.explicitPort) {
    const found = running.find((entry) => entry.port === options.port);
    if (found) {
      const { attachable, reason } = await inspectTunnelAttachability(found.port, { requireHealthy: true });
      if (attachable) return found;
      if (reason === 'desktop') throw desktopOnPort(options.port);
      throw new Error(
        `Port ${options.port} is not an attachable PiChamber tunnel instance. Ensure it is healthy and running PiChamber CLI runtime.`
      );
    }
    const systemInfo = await fetchSystemInfoFromPort(options.port, globalThis.fetch, options.host);
    if (isDesktopRuntimeForPort(systemInfo, options.port)) throw desktopOnPort(options.port);
    const started = await autoStartInstance(options, serveCommand);
    if (!started) throw noInstanceOnPort(options.port);
    return started;
  }

  const attachable = [];
  let sawDesktop = false;
  for (const entry of running) {
    const attachability = await inspectTunnelAttachability(entry.port, { requireHealthy: true });
    if (attachability.reason === 'desktop') sawDesktop = true;
    if (attachability.attachable) attachable.push(entry);
  }
  if (attachable.length === 1) return attachable[0];
  if (attachable.length > 1) {
    const ports = attachable.map((entry) => entry.port).join(', ');
    throw new Error(`Multiple attachable PiChamber instances found: ${ports}. Use --port <port> or --all.`);
  }
  const started = await autoStartInstance(options, serveCommand);
  if (started) return started;
  throw new Error(sawDesktop
    ? 'Only PiChamber Desktop instance(s) detected. Tunnel attach requires a CLI instance from `pichamber serve`.'
    : 'No attachable PiChamber instance found. Start one with `pichamber serve`.');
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
    return;
  }
  if (isQuietMode(options)) {
    for (const result of results) {
      if (result.error) process.stderr.write(`port ${result.port} failed: ${result.error}\n`);
      else process.stdout.write(`port ${result.port} ${quietLine(result)}\n`);
    }
    return;
  }
  clackIntro(title);
  for (const result of results) {
    if (result.error) logStatus('error', `port ${result.port} failed`, result.error);
    else showResult(result);
  }
  clackOutro(`${results.length} instance(s)`);
}

function formatModeRequirements({ key, requires }) {
  if (key === 'managed-local') return 'config-path (or default cloudflared config)';
  return requires.join(', ') || 'none';
}

const loadProfiles = (options) => ensureTunnelProfilesMigrated({ shouldWarn: shouldRenderHumanOutput(options) });
const profileTitle = (profile) => `${profile.name} (${profile.provider}/${profile.mode})`;
const profileLine = (profile) => `${profile.name} ${profile.provider}/${profile.mode} ${profile.hostname}`;

function requireNamedProfile(profiles, options, sub) {
  const name = trimmed(options.name);
  if (!name) throw new Error(`\`tunnel profile ${sub}\` requires --name <name>.`);
  const { profile, error } = resolveProfileByName(profiles, name, options.provider);
  if (!profile) throw new Error(error);
  return profile;
}

function listProfiles(options, saved) {
  const provider = lowerTrimmed(options.provider);
  const profiles = provider ? saved.filter((entry) => entry.provider === provider) : saved;
  if (isJsonMode(options)) {
    printJson({ profiles: profiles.map((entry) => redactProfileForOutput(entry, options.showSecrets)) });
    return;
  }
  if (isQuietMode(options)) {
    for (const profile of profiles) process.stdout.write(`${profileLine(profile)}\n`);
    return;
  }
  clackIntro('Tunnel Profiles');
  for (const profile of profiles) {
    logStatus('success', profileTitle(profile), `${profile.hostname} ${formatProfileTokenStatus(profile, options.showSecrets)}`);
  }
  clackOutro(`${profiles.length} profile(s)`);
}

function showProfile(options, profiles) {
  const profile = requireNamedProfile(profiles, options, 'show');
  const tokenStatus = formatProfileTokenStatus(profile, options.showSecrets);
  if (isJsonMode(options)) {
    printJson({ profile: redactProfileForOutput(profile, options.showSecrets) });
    return;
  }
  if (isQuietMode(options)) {
    process.stdout.write(`${profileLine(profile)} ${tokenStatus}\n`);
    return;
  }
  clackIntro('Tunnel Profile');
  logStatus('success', profileTitle(profile), `${profile.hostname} ${tokenStatus}`);
  clackOutro('show complete');
}

function removeProfile(options, profiles) {
  const profile = requireNamedProfile(profiles, options, 'remove');
  writeTunnelProfilesToDisk(profiles.filter((entry) => entry.id !== profile.id));
  if (isJsonMode(options)) {
    printJson({ ok: true, removed: redactProfileForOutput(profile, options.showSecrets) });
    return;
  }
  if (isQuietMode(options)) {
    process.stdout.write(`removed ${profileLine(profile)}\n`);
    return;
  }
  clackIntro('Tunnel Profile Removed');
  logStatus('success', profileTitle(profile), profile.hostname);
  clackOutro('remove complete');
}

const requiredText = (message) => (value) => (trimmed(value) ? undefined : message);

async function addProfile(options, profiles, boldText) {
  const askStep = (prompt) => ask(prompt, 'Profile add cancelled.');
  const interactive = canPrompt(options);
  let provider = lowerTrimmed(options.provider);
  let mode = lowerTrimmed(options.mode);
  let name = trimmed(options.name);
  let hostname = trimmed(options.hostname);
  let token = trimmed(resolveToken(options));

  if (interactive) {
    provider ||= DEFAULT_TUNNEL_PROVIDER_CAPABILITIES[0].provider;
    mode ||= 'managed-remote';
    name ||= trimmed(await askStep(clackText({
      message: 'Profile name (Enter to accept/edit)',
      placeholder: 'prod-main',
      initialValue: 'prod-main',
      validate: requiredText('Profile name is required.'),
    })));
    const saved = findProfile(profiles, provider, name);
    hostname ||= trimmed(await askStep(clackText({
      message: 'Tunnel hostname (Enter to accept/edit)',
      placeholder: saved?.hostname || 'app.example.com',
      initialValue: saved?.hostname || 'app.example.com',
      validate: requiredText('Hostname is required.'),
    })));
    if (!token && saved?.token) {
      const reuse = await askStep(clackConfirm({
        message: `Reuse saved token for profile '${saved.name}'?`,
        initialValue: true,
      }));
      if (reuse) token = saved.token;
    }
  }

  if (!provider || !mode || !name || !hostname) {
    throw new Error('`tunnel profile add` requires --provider, --mode managed-remote, --name, and --hostname.');
  }
  if (!token && interactive) {
    token = trimmed(await askStep(clackPassword({ message: `Enter tunnel token for profile '${name}'` })));
    if (!token) throw new PromptCancelled('Profile add cancelled.');
  }
  if (!token) throw new Error('`tunnel profile add` requires a token (--token, --token-file, or --token-stdin).');
  if (mode !== 'managed-remote') throw new Error('`tunnel profile add` currently supports only --mode managed-remote.');

  const exists = Boolean(findProfile(profiles, provider, name));
  if (options.dryRun) {
    const profile = { name, provider, mode, hostname, token };
    if (isJsonMode(options)) {
      printJson({
        ok: true,
        dryRun: true,
        action: exists ? 'overwrite' : 'create',
        profile: redactProfileForOutput(profile, options.showSecrets),
      });
    } else if (!isQuietMode(options)) {
      clackIntro('Tunnel Profile Add (dry-run)');
      logStatus('info', `Would ${exists ? 'overwrite' : 'create'}: ${profileTitle(profile)}`, `${hostname} ${formatProfileTokenStatus(profile, options.showSecrets)}`);
      clackOutro('dry-run complete (no changes applied)');
    }
    return;
  }

  if (exists && !options.force) {
    const question = `Profile '${name}' already exists for provider '${provider}'.`;
    if (!interactive) throw new Error(`${question} Use --force to overwrite.`);
    const overwrite = await askStep(clackConfirm({ message: `${question} Overwrite?` }));
    if (!overwrite) throw new PromptCancelled('Profile add cancelled.');
  }

  const added = saveProfile(profiles, { provider, name, mode, hostname, token });
  if (isJsonMode(options)) {
    printJson({ ok: true, profile: redactProfileForOutput(added, options.showSecrets) });
    return;
  }
  if (isQuietMode(options)) {
    process.stdout.write(`saved ${profileLine(added)}\n`);
    return;
  }
  console.log('');
  clackIntro(boldText('Tunnel Profile Saved'));
  logStatus('success', profileTitle(added), `${added.hostname} ${formatProfileTokenStatus(added, options.showSecrets)}`);
  clackOutro('save complete');
  logStatus('info', '[START_PROFILE]', `pichamber tunnel start --profile ${added.name}`);
  clackOutro('');
}

const unknownSubcommand = (kind, name, known) => {
  const suggestion = findClosestMatch(name, known);
  const hint = suggestion ? ` Did you mean '${suggestion}'?` : '';
  return new TunnelCliError(`Unknown ${kind} subcommand '${name}'.${hint} Use 'pichamber tunnel help'.`, EXIT_CODE.USAGE_ERROR);
};

const PROFILE_SUBCOMMANDS = { list: listProfiles, show: showProfile, add: addProfile, remove: removeProfile };

async function handleTunnelProfileSubcommand(options, action, { boldText }) {
  const sub = lowerTrimmed(action);
  const profiles = loadProfiles(options);
  const known = Object.keys(PROFILE_SUBCOMMANDS);

  if (!sub) {
    if (isJsonMode(options)) {
      printJson({ command: 'tunnel profile', subcommands: known });
    } else if (!isQuietMode(options)) {
      clackIntro('Tunnel Profile');
      logStatus('info', 'Available subcommands', known.join(', '));
      clackLog.step('List profiles: `pichamber tunnel profile list`');
      clackLog.step('Show one profile: `pichamber tunnel profile show --name <name>`');
      clackLog.step('Add profile: `pichamber tunnel profile add --provider cloudflare --mode managed-remote --name <name> --hostname <host> --token <token>`');
      clackLog.step('Remove profile: `pichamber tunnel profile remove --name <name>`');
      clackOutro('Choose a subcommand');
    }
    return;
  }
  if (!Object.hasOwn(PROFILE_SUBCOMMANDS, sub)) throw unknownSubcommand('tunnel profile', sub, known);
  await PROFILE_SUBCOMMANDS[sub](options, profiles, boldText);
}

function providersCommand(options) {
  const providers = DEFAULT_TUNNEL_PROVIDER_CAPABILITIES;
  if (isJsonMode(options)) {
    printJson({
      providers: providers.map((provider) => ({
        ...provider,
        modes: provider.modes.map((mode) => ({ ...mode, displayRequires: formatModeRequirements(mode) })),
      })),
      source: 'cli',
    });
    return;
  }
  if (isQuietMode(options)) {
    for (const { provider, modes } of providers) {
      process.stdout.write(`provider ${provider} modes ${modes.length}\n`);
      for (const mode of modes) {
        process.stdout.write(`mode ${mode.key} requires ${formatModeRequirements(mode).replace(/,\s+/g, ',')}\n`);
      }
    }
    return;
  }
  clackIntro('Tunnel Providers');
  for (const { provider, modes } of providers) {
    clackLog.success(`${clackFormatProviderWithIcon(provider)} — ${modes.length} mode(s)`);
    for (const mode of modes) clackLog.step(`${mode.key} — ${mode.label}\n  requires: ${formatModeRequirements(mode)}`);
  }
  clackOutro(`${providers.length} provider(s)`);
}

async function readyCommand(options) {
  const results = await askInstances(await findInstances(options), 'check', 'result');
  const describe = ({ available, version, message }) => (available ? version || 'unknown version' : message || 'not ready');
  printInstanceResults(options, results, {
    title: 'Tunnel Ready',
    quietLine: ({ result }) => `${result.available ? 'ready' : 'not-ready'} ${result.provider} ${describe(result)}`,
    showResult: ({ port, result }) => logStatus(
      result.available ? 'success' : 'warning',
      `port ${port} provider ${clackFormatProviderWithIcon(result.provider)}`,
      result.available ? `ready (${describe(result)})` : describe(result),
    ),
  });
}

async function statusCommand(options) {
  const results = await askInstances(await findInstances(options), 'status', 'status');
  printInstanceResults(options, results, {
    title: 'Tunnel Status',
    quietLine: ({ status }) => (
      `${status.active ? 'active' : 'inactive'} ${status.provider || 'unknown'}/${status.mode || 'unknown'} ${status.url || 'n/a'}`
    ),
    showResult: ({ port, status }) => logStatus(
      status.active ? 'success' : 'neutral',
      `port ${port} ${status.active ? 'active' : 'inactive'} (${clackFormatProviderWithIcon(status.provider)}/${status.mode || 'unknown'})`,
      status.url || 'n/a',
    ),
  });
}

async function stopTunnelCommand(options) {
  const entries = options.all ? await findInstances(options) : [await findInstance(options)];
  if (entries.length > 1 && !options.force && canPrompt(options)) {
    const shouldStop = await ask(clackConfirm({ message: `Stop tunnels on all ${entries.length} instances?` }), 'Tunnel stop cancelled.');
    if (!shouldStop) throw new PromptCancelled('Tunnel stop cancelled.');
  }

  const results = [];
  for (const { port } of entries) {
    const spinner = createSpinner(options);
    spinner?.start(`Stopping tunnel on port ${port}...`);
    const result = await askInstance(port, 'stop', 'result', { method: 'POST' });
    if (result.error) spinner?.error(`Failed to stop tunnel on port ${port}`);
    else spinner?.stop(`Stopped tunnel on port ${port}`);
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

const askStart = (prompt) => ask(prompt, 'Tunnel start cancelled.');

/** Fills in what a start still needs from a saved profile. What the user typed wins. */
const withProfile = (plan, profile) => ({
  ...plan,
  profile,
  provider: plan.provider || profile.provider,
  mode: plan.mode || profile.mode,
  token: plan.token || profile.token,
  hostname: plan.hostname || profile.hostname,
});

async function askSavedProfile(plan, profiles) {
  // Stored quick profiles from older versions can no longer start, so they
  // are hidden here instead of failing after selection.
  const startable = profiles.filter((entry) => entry.mode !== 'quick');
  if (startable.length === 0) return plan;
  const choice = await askStart(clackSelect({
    message: 'Start from a saved profile or choose a mode?',
    options: [
      { value: '__mode__', label: 'Choose a mode manually' },
      ...startable.map((profile) => ({ value: profile.id, label: profileTitle(profile), hint: profile.hostname })),
    ],
  }));
  const chosen = startable.find((profile) => profile.id === choice);
  return chosen ? withProfile(plan, chosen) : plan;
}

async function askMode(provider) {
  const modes = DEFAULT_TUNNEL_PROVIDER_CAPABILITIES.find((entry) => entry.provider === provider)?.modes ?? [];
  if (modes.length === 0) return '';
  return askStart(clackSelect({
    message: `Select tunnel mode for ${clackFormatProviderWithIcon(provider)}`,
    options: modes.map((mode) => ({
      value: mode.key,
      label: `${mode.key} — ${mode.label}`,
      hint: `requires: ${formatModeRequirements(mode)}`,
    })),
  }));
}

/** Asks whether to keep the typed settings, and returns the saved profile if so. */
async function askToSaveProfile({ provider, hostname, token }, profiles) {
  const choice = await askStart(clackSelect({
    message: 'Run once, or save profile and run?',
    options: [
      { value: 'run', label: 'Run once', hint: 'Do not save profile' },
      { value: 'save-run', label: 'Save profile and run', hint: 'Reuse with --profile later' },
    ],
  }));
  if (choice !== 'save-run') return null;

  const suggestedName = suggestProfileNameFromHostname(hostname);
  const name = trimmed(await askStart(clackText({
    message: 'Profile name',
    placeholder: suggestedName,
    initialValue: suggestedName,
    validate: requiredText('Profile name is required.'),
  })));
  if (findProfile(profiles, provider, name)) {
    const overwrite = await askStart(clackConfirm({
      message: `Profile '${name}' already exists. Overwrite and run?`,
      initialValue: true,
    }));
    if (!overwrite) throw new PromptCancelled('Tunnel start cancelled.');
  }
  return saveProfile(profiles, { provider, name, mode: 'managed-remote', hostname, token });
}

async function completeManagedRemotePlan(plan, options) {
  const interactive = canPrompt(options);
  let { hostname, token, profile } = plan;
  if (!hostname && !interactive) throw new Error('Managed-remote mode requires --hostname <hostname>.');
  if (!hostname) {
    const [last] = loadProfiles(options)
      .filter((entry) => entry.provider === plan.provider && entry.mode === 'managed-remote')
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const suggestedHostname = last?.hostname || 'app.example.com';
    hostname = trimmed(await askStart(clackText({
      message: 'Enter managed-remote tunnel hostname',
      placeholder: suggestedHostname,
      initialValue: suggestedHostname,
      validate: requiredText('Hostname is required.'),
    })));
  }
  if (!token && !interactive) {
    throw new Error('Managed-remote mode requires a token (--token, --token-file, or --token-stdin).');
  }
  if (!token) {
    token = trimmed(await askStart(clackPassword({ message: 'Enter managed-remote tunnel token' })));
    if (!token) throw new PromptCancelled('Tunnel start cancelled.');
  }
  if (!profile && interactive) {
    profile = await askToSaveProfile({ ...plan, hostname, token }, loadProfiles(options));
  }
  if (typeof options.token === 'string' && !options.tokenFile && !options.tokenStdin && interactive) {
    clackBox(
      'Token passed via --token is visible in your shell history and process list.\n' +
      'Consider using --token-file or --token-stdin for better security.',
      'Security Warning',
    );
  }
  return { ...plan, hostname, token, profile };
}

async function askConfigPath() {
  const defaultPath = getDefaultCloudflaredConfigPath();
  const suggestedPath = readLastManagedLocalConfigPath() || defaultPath;
  const foundPath = [suggestedPath, defaultPath].find(isReadableRegularFile);
  let configPath = '';
  if (foundPath) {
    const choice = await askStart(clackSelect({
      message: 'Managed-local config',
      options: [
        { value: 'default', label: 'Use found config', hint: foundPath },
        { value: 'custom', label: 'Enter config path' },
      ],
    }));
    if (choice === 'default') configPath = foundPath;
  }
  configPath ||= trimmed(await askStart(clackText({
    message: 'Enter managed-local config path',
    placeholder: suggestedPath,
    initialValue: suggestedPath,
    validate: requiredText('Config path is required.'),
  })));
  writeLastManagedLocalConfigPath(configPath);
  return configPath;
}

/** Asks which server to use when several run. Returns its port, or null when there is nothing to choose. */
async function askInstancePort() {
  const running = await discoverRunningInstances();
  if (running.length <= 1) return null;
  const safe = running.filter((entry) => !isUnsafeBrowserPort(entry.port));
  if (safe.length === 0) {
    throw new TunnelCliError(
      'All discovered PiChamber instance ports are browser-unsafe. Start or target a safe port (3000, 5173, 8080, or high ephemeral).',
      EXIT_CODE.USAGE_ERROR,
    );
  }
  const checks = await Promise.all(safe.map((entry) => inspectTunnelAttachability(entry.port, { requireHealthy: true })));
  const attachable = safe.filter((_entry, index) => checks[index].attachable);
  if (attachable.length === 0) {
    throw new TunnelCliError(
      'No attachable PiChamber CLI instances found on safe ports. Start one with `pichamber serve --port 3000`.',
      EXIT_CODE.USAGE_ERROR,
    );
  }
  return askStart(clackSelect({
    message: 'Select PiChamber instance port',
    options: attachable.map((entry) => ({ value: entry.port, label: `port ${entry.port}` })),
  }));
}

async function waitForStartedInstance(port, options) {
  const progress = await createProgress(options, { max: HEALTH_WAIT_SECONDS });
  progress?.start(`Waiting for PiChamber on port ${port} to become healthy (up to ${HEALTH_WAIT_SECONDS}s)...`);
  let shownSeconds = 0;
  const healthy = await waitForServerHealth(port, {
    timeoutMs: HEALTH_WAIT_SECONDS * 1000,
    intervalMs: 250,
    onTick({ elapsedMs, complete }) {
      const seconds = complete ? HEALTH_WAIT_SECONDS : Math.min(HEALTH_WAIT_SECONDS, Math.floor(elapsedMs / 1000));
      if (!progress || seconds <= shownSeconds) return;
      progress.advance(seconds - shownSeconds);
      shownSeconds = seconds;
      if (!complete) progress.message(`Waiting for PiChamber health (${seconds}s / ${HEALTH_WAIT_SECONDS}s)...`);
    },
  });
  if (!healthy) {
    progress?.stop('PiChamber is still starting');
    throw new Error(
      `PiChamber on port ${port} is still starting after ${HEALTH_WAIT_SECONDS}s. Startup time can vary by machine performance. ` +
      `Wait another minute, then check health with \`curl -fsS ${buildLocalUrl(port, '/health')}\`. ` +
      `If health is OK, retry tunnel start with \`pichamber tunnel start --port ${port}\`. ` +
      `For diagnostics run \`pichamber logs -p ${port}\`.`
    );
  }
  progress?.stop(`Instance ${port} is healthy`);
}

async function requestTunnelStart(port, payload, options) {
  const seeLogs = `Run \`pichamber logs -p ${port}\` for details.`;
  const spinner = createSpinner(options);
  spinner?.start(`Starting ${clackFormatProviderWithIcon(payload.provider)}/${payload.mode} tunnel...`);
  let response;
  let body;
  try {
    ({ response, body } = await requestJson(port, '/api/pichamber/tunnel/start', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 60000,
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/\/api\/pichamber\/tunnel\/start/.test(message) && /timed out/.test(message)) {
      spinner?.error('Tunnel start timed out');
      throw new Error(
        `Tunnel start timed out after 60s. cloudflared may still be starting; check with \`pichamber tunnel status --port ${port}\`. ${seeLogs}`
      );
    }
    spinner?.error('Tunnel start failed');
    throw new Error(`${message} ${seeLogs}`);
  }
  if (!response.ok || !body?.ok) {
    spinner?.error('Tunnel start failed');
    const message = body?.error || `Tunnel start failed (${response.status})`;
    const cloudflareTimedOut = /context deadline exceeded|Client\.Timeout exceeded while awaiting headers|failed to request Tunnel/i.test(message);
    throw new Error(`${cloudflareTimedOut ? 'Cloudflare tunnel request timed out. ' : ''}${message} ${seeLogs}`);
  }
  // Cleared, not stopped: the success section below says that it started.
  spinner?.clear();
  return body;
}

function printStartedTunnel(port, body, { plan, replayCommand, boldText }) {
  console.log('');
  clackIntro(boldText('Tunnel Started'));
  logStatus('success', `port ${port} ${clackFormatProviderWithIcon(body.provider)}/${body.mode}`);
  logStatus('success', body.connectUrl || body.url || 'n/a');
  if (body.replacedTunnel) {
    logStatus(
      'warning',
      `replaced previous ${body.replaced?.mode || 'unknown'} tunnel`,
      `revoked ${body.revokedBootstrapCount || 0}, invalidated ${body.invalidatedSessionCount || 0}`,
    );
  }
  clackOutro('');

  console.log('');
  clackIntro('Optional Tips');
  logStatus('info', 'Check status', 'pichamber tunnel status');
  logStatus('info', 'Stop tunnel', 'pichamber tunnel stop');
  logStatus('info', 'If needed, repeat with same settings', replayCommand);
  if (!plan.profile && plan.mode === 'managed-remote') {
    logStatus('info', 'Optional: save reusable profile (stores hostname + token locally)', buildTunnelProfileAddCommand(plan));
    logStatus('info', 'Start from saved profile', 'pichamber tunnel start --profile <name>');
  }
  clackOutro('');
}

async function startTunnelCommand(options, { serveCommand, stopCommand, setCancelCleanup, boldText }) {
  const interactive = canPrompt(options);
  const wizard = interactive && !trimmed(options.profile) && !trimmed(options.mode);
  if (options.explicitPort) assertSafeBrowserPort(options.port, { context: 'Tunnel start' });

  let plan = {
    provider: lowerTrimmed(options.provider),
    mode: lowerTrimmed(options.mode),
    hostname: trimmed(options.hostname),
    token: trimmed(resolveToken(options)),
    profile: null,
  };
  if (trimmed(options.profile)) {
    const { profile, error } = resolveProfileByName(loadProfiles(options), options.profile, plan.provider);
    if (!profile) throw new Error(error);
    plan = withProfile(plan, profile);
  } else if (wizard) {
    plan = await askSavedProfile(plan, loadProfiles(options));
  }
  plan.provider ||= 'cloudflare';

  // Refused in every output mode, before anything else is asked.
  if (plan.mode === 'quick') throwQuickTunnelRemoved();
  if (!plan.mode && interactive) plan.mode = await askMode(plan.provider);
  if (!plan.mode) throwTunnelModeRequired();
  if (plan.mode === 'managed-remote') {
    plan = await completeManagedRemotePlan(plan, options);
  }
  let configPath = trimmed(options.configPath);
  if (plan.mode === 'managed-local' && !configPath && interactive) configPath = await askConfigPath();
  const { provider, mode, hostname, token, profile } = plan;
  const { connectTtlMs, sessionTtlMs } = await resolveTunnelTtlOverrides(options);

  if (options.dryRun) {
    if (isJsonMode(options)) {
      printJson({
        ok: true,
        dryRun: true,
        provider,
        mode,
        hostname: hostname || null,
        hasToken: Boolean(token),
        profile: profile?.name ?? null,
        configPath: configPath || null,
        connectTtlMs: connectTtlMs ?? null,
        sessionTtlMs: sessionTtlMs ?? null,
      });
    } else if (!isQuietMode(options)) {
      clackIntro('Tunnel Start (dry-run)');
      logStatus('info', `Would start ${clackFormatProviderWithIcon(provider)}/${mode}`, hostname || '(hostname from config)');
      clackOutro('dry-run complete (no changes applied)');
    }
    return;
  }

  const chosenPort = !options.explicitPort && interactive ? await askInstancePort() : null;
  const target = chosenPort ? { ...options, port: chosenPort, explicitPort: true } : options;

  if (wizard) {
    logStatus('info', 'Review tunnel', [
      `Provider: ${provider}`,
      `Mode: ${mode}`,
      `Target: ${target.explicitPort ? `port ${target.port}` : 'running or auto-started server'}`,
      `Hostname: ${hostname || 'n/a (managed-local uses its config file)'}`,
      `Profile: ${profile?.name || 'none'}`,
    ].join('\n'));
    const approved = await askStart(clackConfirm({ message: 'Start this tunnel?', initialValue: true }));
    if (!approved) throw new PromptCancelled('Tunnel start cancelled.');
  }

  const { port, autoStarted } = await resolveStartInstance(target, serveCommand);
  if (autoStarted) {
    if (shouldRenderHumanOutput(options)) {
      logStatus('info', `Using auto-started instance on port ${port}`, `logs: pichamber logs -p ${port}`);
    }
    setCancelCleanup(() => stopCommand({ explicitPort: true, port }));
    await waitForStartedInstance(port, options);
  }

  const body = await requestTunnelStart(port, {
    provider,
    mode,
    connectTtlMs,
    sessionTtlMs,
    ...(configPath ? { configPath } : {}),
    ...(token ? { token } : {}),
    ...(hostname ? { hostname } : {}),
  }, options);

  const replayCommand = buildTunnelStartReplayCommand({
    port,
    provider,
    mode,
    profileName: profile?.name,
    configPath,
    hostname,
    connectTtlMs,
    sessionTtlMs,
    qr: options.qr === true,
    noQr: options.noQr === true,
    includeTokenPlaceholder: !profile && mode === 'managed-remote',
    tokenViaStdin: options.tokenStdin === true,
    tokenFileProvided: Boolean(trimmed(options.tokenFile)),
  });
  if (isJsonMode(options)) {
    printJson({ port, replayCommand, ...body });
  } else if (isQuietMode(options)) {
    process.stdout.write(`port ${port} ${body.connectUrl || body.url || 'n/a'}\n`);
  } else {
    printStartedTunnel(port, body, { plan, replayCommand, boldText });
  }
  setCancelCleanup(null);

  const url = body.connectUrl || body.url;
  if (url && shouldDisplayTunnelQr(options)) await displayTunnelQrCode(url);
}

function completionCommand(shell = 'bash') {
  const completionScript = generateCompletionScript(shell);
  if (!completionScript) {
    throw new TunnelCliError(`Unsupported shell '${shell}'. Supported: bash, zsh, fish.`, EXIT_CODE.USAGE_ERROR);
  }
  process.stdout.write(completionScript);
}

export function createTunnelCommand(deps) {
  const subcommands = {
    help: () => showTunnelHelp(),
    providers: providersCommand,
    ready: readyCommand,
    doctor: (options) => doctorCommand(options, deps),
    status: statusCommand,
    start: (options) => startTunnelCommand(options, deps),
    stop: stopTunnelCommand,
    profile: (options, action) => handleTunnelProfileSubcommand(options, action, deps),
    completion: (_options, action) => completionCommand(action || undefined),
  };
  return async (options, subcommand, action) => {
    if (!Object.hasOwn(subcommands, subcommand)) throw unknownSubcommand('tunnel', subcommand, Object.keys(subcommands));
    try {
      await subcommands[subcommand](options, action);
    } catch (error) {
      if (!(error instanceof PromptCancelled)) throw error;
      clackCancel(error.message);
    }
  };
}
