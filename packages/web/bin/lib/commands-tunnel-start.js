import { interrupt } from '../cli-interrupt.js';
import { EXIT_CODE, TunnelCliError } from './cli-errors.js';
import { fetchSystemInfoFromPort, requestJson, waitForServerHealth } from './cli-http.js';
import { checkTunnelTarget, discoverRunningInstances, getLatestInstance, isDesktopRuntimeForPort } from './cli-lifecycle.js';
import { assertSafeBrowserPort, buildLocalUrl, isUnsafeBrowserPort } from './cli-network.js';
import { readLastManagedLocalConfigPath, writeLastManagedLocalConfigPath } from './cli-paths.js';
import { DEFAULT_TUNNEL_PROVIDER_CAPABILITIES, formatModeRequirements } from './cli-tunnel-capabilities.js';
import {
  findProfile,
  loadProfiles,
  lowerTrimmed,
  profileTitle,
  requireProfile,
  resolveToken,
  saveProfile,
  suggestProfileNameFromHostname,
  trimmed,
} from './cli-tunnel-profiles.js';
import {
  askRequiredText,
  buildTunnelProfileAddCommand,
  buildTunnelStartReplayCommand,
  getDefaultCloudflaredConfigPath,
  isReadableRegularFile,
  resolveTunnelTtlOverrides,
} from './cli-tunnel-utils.js';
import {
  PromptCancelled,
  ask,
  boldText,
  intro,
  outro,
  box,
  confirm,
  select,
  password,
  canPrompt,
  createProgress,
  createSpinner,
  shouldRenderHumanOutput,
  printQrCode,
  printResult,
  logStatus,
  formatProviderWithIcon,
} from '../cli-output.js';

const HEALTH_WAIT_SECONDS = 60;
const CANCELLED = 'Tunnel start cancelled.';

const QUICK_TUNNEL_REMOVED = 'Quick tunnels were removed because their URL changed on every restart. Use `pichamber pair --tailscale [--public]` or `pichamber tunnel start --mode managed-remote --token-file <path> --hostname <host>`.';
const MODE_REQUIRED = 'A tunnel mode is required: --mode managed-remote or --mode managed-local. Quick tunnels were removed; use `pichamber pair --tailscale [--public]` or `pichamber tunnel profile add --mode managed-remote --name <name> --hostname <host> --token-file <path>`.';

const usageError = (message, code) => Object.assign(new TunnelCliError(message, EXIT_CODE.USAGE_ERROR), code ? { code } : {});
const askStart = (prompt) => ask(prompt, CANCELLED);
const askText = (message, suggested, missing) => askRequiredText(message, suggested, missing, CANCELLED);

/** Whether to show the QR code: what the flag says, or on a terminal outside CI. */
function shouldShowQr(options) {
  if (options.explicitQr) return options.qr;
  return Boolean(process.stdout.isTTY) && ['', '0', 'false', 'no'].includes(lowerTrimmed(process.env.CI));
}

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
  const choice = await askStart(select({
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
  return askStart(select({
    message: `Select tunnel mode for ${formatProviderWithIcon(provider)}`,
    options: modes.map((mode) => ({
      value: mode.key,
      label: `${mode.key} — ${mode.label}`,
      hint: `requires: ${formatModeRequirements(mode)}`,
    })),
  }));
}

/** Asks whether to keep the typed settings, and returns the saved profile if so. */
async function askToSaveProfile({ provider, hostname, token }, profiles) {
  const choice = await askStart(select({
    message: 'Run once, or save profile and run?',
    options: [
      { value: 'run', label: 'Run once', hint: 'Do not save profile' },
      { value: 'save-run', label: 'Save profile and run', hint: 'Reuse with --profile later' },
    ],
  }));
  if (choice !== 'save-run') return null;

  const name = await askText('Profile name', suggestProfileNameFromHostname(hostname), 'Profile name is required.');
  if (findProfile(profiles, provider, name)) {
    const overwrite = await askStart(confirm({ message: `Profile '${name}' already exists. Overwrite and run?`, initialValue: true }));
    if (!overwrite) throw new PromptCancelled(CANCELLED);
  }
  return saveProfile(profiles, { provider, name, mode: 'managed-remote', hostname, token });
}

async function completeManagedRemotePlan(plan, options) {
  let { hostname, token, profile } = plan;
  if (!canPrompt(options)) {
    if (!hostname) throw new Error('Managed-remote mode requires --hostname <hostname>.');
    if (!token) throw new Error('Managed-remote mode requires a token (--token, --token-file, or --token-stdin).');
    return plan;
  }

  const profiles = loadProfiles(options);
  if (!hostname) {
    const [last] = profiles
      .filter((entry) => entry.provider === plan.provider && entry.mode === 'managed-remote')
      .sort((a, b) => b.updatedAt - a.updatedAt);
    hostname = await askText('Enter managed-remote tunnel hostname', last?.hostname || 'app.example.com', 'Hostname is required.');
  }
  token ||= trimmed(await askStart(password({ message: 'Enter managed-remote tunnel token' })));
  if (!token) throw new PromptCancelled(CANCELLED);
  profile ??= await askToSaveProfile({ ...plan, hostname, token }, profiles);
  if (options.token) {
    box(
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
  const choice = foundPath && await askStart(select({
    message: 'Managed-local config',
    options: [
      { value: 'default', label: 'Use found config', hint: foundPath },
      { value: 'custom', label: 'Enter config path' },
    ],
  }));
  const configPath = choice === 'default'
    ? foundPath
    : await askText('Enter managed-local config path', suggestedPath, 'Config path is required.');
  writeLastManagedLocalConfigPath(configPath);
  return configPath;
}

/** What to start, from the flags, a saved profile, and what the user is asked. */
async function planTunnel(options, isWizard) {
  let plan = {
    provider: lowerTrimmed(options.provider),
    mode: lowerTrimmed(options.mode),
    hostname: trimmed(options.hostname),
    token: trimmed(resolveToken(options)),
    configPath: trimmed(options.configPath),
    profile: null,
  };
  if (trimmed(options.profile)) plan = withProfile(plan, requireProfile(loadProfiles(options), options.profile, plan.provider));
  else if (isWizard) plan = await askSavedProfile(plan, loadProfiles(options));
  plan.provider ||= 'cloudflare';

  // Refused in every output mode, before anything else is asked.
  if (plan.mode === 'quick') throw usageError(QUICK_TUNNEL_REMOVED, 'quick_tunnel_removed');
  if (canPrompt(options)) plan.mode ||= await askMode(plan.provider);
  if (!plan.mode) throw usageError(MODE_REQUIRED, 'tunnel_mode_required');
  if (plan.mode === 'managed-remote') plan = await completeManagedRemotePlan(plan, options);
  if (plan.mode === 'managed-local' && canPrompt(options)) plan.configPath ||= await askConfigPath();
  return { ...plan, ...await resolveTunnelTtlOverrides(options) };
}

/** Asks which server to use when several run. Returns its port, or null when there is nothing to choose. */
async function askInstancePort() {
  const running = await discoverRunningInstances();
  if (running.length <= 1) return null;
  const safe = running.filter((entry) => !isUnsafeBrowserPort(entry.port));
  if (safe.length === 0) {
    throw usageError('All discovered PiChamber instance ports are browser-unsafe. Start or target a safe port (3000, 5173, 8080, or high ephemeral).');
  }
  const checks = await Promise.all(safe.map((entry) => checkTunnelTarget(entry.port)));
  const usable = safe.filter((_entry, index) => checks[index] === 'ok');
  if (usable.length === 0) {
    throw usageError('No attachable PiChamber CLI instances found on safe ports. Start one with `pichamber serve --port 3000`.');
  }
  return askStart(select({
    message: 'Select PiChamber instance port',
    options: usable.map((entry) => ({ value: entry.port, label: `port ${entry.port}` })),
  }));
}

/** The running CLI server to start a tunnel on, or null when one has to be started. The desktop app cannot hold a tunnel. */
async function findTarget({ explicitPort, port, host }) {
  const running = await discoverRunningInstances();
  if (!explicitPort) {
    const checks = [];
    for (const entry of running) checks.push(await checkTunnelTarget(entry.port));
    const usable = running.filter((_entry, index) => checks[index] === 'ok');
    if (usable.length > 1) {
      throw new Error(`Multiple attachable PiChamber instances found: ${usable.map((entry) => entry.port).join(', ')}. Use --port <port> or --all.`);
    }
    return usable[0] ?? null;
  }

  const found = running.find((entry) => entry.port === port);
  const state = found && await checkTunnelTarget(port);
  if (state === 'ok') return found;
  if (state === 'desktop' || (!found && isDesktopRuntimeForPort(await fetchSystemInfoFromPort(port, host), port))) {
    throw new Error(`Port ${port} is used by PiChamber Desktop app. Tunnel attach requires a CLI instance from \`pichamber serve\`.`);
  }
  if (found) {
    throw new Error(`Port ${port} is not an attachable PiChamber tunnel instance. Ensure it is healthy and running PiChamber CLI runtime.`);
  }
  return null;
}

async function waitForStartedInstance(port, options) {
  const progress = createProgress(options, { max: HEALTH_WAIT_SECONDS });
  progress?.start(`Waiting for PiChamber on port ${port} to become healthy (up to ${HEALTH_WAIT_SECONDS}s)...`);
  let shownSeconds = 0;
  const isHealthy = await waitForServerHealth(port, {
    timeoutMs: HEALTH_WAIT_SECONDS * 1000,
    onWait(elapsedMs) {
      const seconds = Math.floor(elapsedMs / 1000);
      if (seconds <= shownSeconds) return;
      progress?.advance(seconds - shownSeconds, `Waiting for PiChamber health (${seconds}s / ${HEALTH_WAIT_SECONDS}s)...`);
      shownSeconds = seconds;
    },
  });
  if (!isHealthy) {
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
  spinner?.start(`Starting ${formatProviderWithIcon(payload.provider)}/${payload.mode} tunnel...`);
  try {
    const { response, body } = await requestJson(port, '/api/pichamber/tunnel/start', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 60000,
    });
    if (!response.ok || !body?.ok) {
      const message = body?.error || `Tunnel start failed (${response.status})`;
      const hasCloudflareTimedOut = /context deadline exceeded|Client\.Timeout exceeded while awaiting headers|failed to request Tunnel/i.test(message);
      throw new Error(`${hasCloudflareTimedOut ? 'Cloudflare tunnel request timed out. ' : ''}${message}`);
    }
    // Cleared, not stopped: the success section says that it started.
    spinner?.clear();
    return body;
  } catch (error) {
    if (/^Request to .* timed out/.test(error.message)) {
      spinner?.error('Tunnel start timed out');
      throw new Error(
        `Tunnel start timed out after 60s. cloudflared may still be starting; check with \`pichamber tunnel status --port ${port}\`. ${seeLogs}`
      );
    }
    spinner?.error('Tunnel start failed');
    throw new Error(`${error.message} ${seeLogs}`);
  }
}

function showStartedTunnel(port, body, plan, replayCommand) {
  console.log('');
  intro(boldText('Tunnel Started'));
  logStatus('success', `port ${port} ${formatProviderWithIcon(body.provider)}/${body.mode}`);
  logStatus('success', body.connectUrl || body.url || 'n/a');
  if (body.replacedTunnel) {
    logStatus(
      'warning',
      `replaced previous ${body.replaced?.mode || 'unknown'} tunnel`,
      `revoked ${body.revokedBootstrapCount || 0}, invalidated ${body.invalidatedSessionCount || 0}`,
    );
  }
  outro('');

  console.log('');
  intro('Optional Tips');
  logStatus('info', 'Check status', 'pichamber tunnel status');
  logStatus('info', 'Stop tunnel', 'pichamber tunnel stop');
  logStatus('info', 'If needed, repeat with same settings', replayCommand);
  if (!plan.profile && plan.mode === 'managed-remote') {
    logStatus('info', 'Optional: save reusable profile (stores hostname + token locally)', buildTunnelProfileAddCommand(plan));
    logStatus('info', 'Start from saved profile', 'pichamber tunnel start --profile <name>');
  }
  outro('');
}

function printDryRun(options, { provider, mode, hostname, token, profile, configPath, connectTtlMs, sessionTtlMs }) {
  printResult(options, {
    json: {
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
    },
    human() {
      intro('Tunnel Start (dry-run)');
      logStatus('info', `Would start ${formatProviderWithIcon(provider)}/${mode}`, hostname || '(hostname from config)');
      outro('dry-run complete (no changes applied)');
    },
  });
}

export function createTunnelStartCommand({ serveCommand, stopCommand }) {
  /** Starts a server for the tunnel. Ctrl+C takes it down again until the tunnel runs. */
  const startServer = async (options) => {
    const startedPort = await serveCommand({ ...options, foreground: false, json: false, quiet: true, silent: true });
    const running = await discoverRunningInstances();
    const started = running.find((entry) => entry.port === startedPort) ?? (options.explicitPort ? null : getLatestInstance(running));
    if (!started) throw new Error('No attachable PiChamber instance found. Start one with `pichamber serve`.');
    const { port } = started;
    if (shouldRenderHumanOutput(options)) logStatus('info', `Using auto-started instance on port ${port}`, `logs: pichamber logs -p ${port}`);
    interrupt.cleanup = () => stopCommand({ explicitPort: true, port });
    await waitForStartedInstance(port, options);
    return started;
  };

  return async function tunnelStartCommand(options) {
    const isWizard = canPrompt(options) && !trimmed(options.profile) && !trimmed(options.mode);
    if (options.explicitPort) assertSafeBrowserPort(options.port, 'Tunnel start');

    const plan = await planTunnel(options, isWizard);
    if (options.dryRun) {
      printDryRun(options, plan);
      return;
    }

    const chosenPort = !options.explicitPort && canPrompt(options) ? await askInstancePort() : null;
    const target = chosenPort ? { ...options, port: chosenPort, explicitPort: true } : options;
    const { provider, mode, hostname, token, configPath, profile, connectTtlMs, sessionTtlMs } = plan;
    if (isWizard) {
      logStatus('info', 'Review tunnel', [
        `Provider: ${provider}`,
        `Mode: ${mode}`,
        `Target: ${target.explicitPort ? `port ${target.port}` : 'running or auto-started server'}`,
        `Hostname: ${hostname || 'n/a (managed-local uses its config file)'}`,
        `Profile: ${profile?.name || 'none'}`,
      ].join('\n'));
      if (!await askStart(confirm({ message: 'Start this tunnel?', initialValue: true }))) throw new PromptCancelled(CANCELLED);
    }

    const { port } = await findTarget(target) ?? await startServer(target);
    const body = await requestTunnelStart(port, {
      provider,
      mode,
      connectTtlMs,
      sessionTtlMs,
      ...(configPath ? { configPath } : {}),
      ...(token ? { token } : {}),
      ...(hostname ? { hostname } : {}),
    }, options);
    interrupt.cleanup = null;

    const url = body.connectUrl || body.url;
    const replayCommand = buildTunnelStartReplayCommand(port, plan, options);
    printResult(options, {
      json: { port, replayCommand, ...body },
      quiet: `port ${port} ${url || 'n/a'}`,
      human: () => showStartedTunnel(port, body, plan, replayCommand),
    });
    if (url && shouldRenderHumanOutput(options) && shouldShowQr(options)) await printQrCode(url);
  };
}
