import { requestJson } from './cli-http.js';
import { resolveDoctorPorts } from './cli-lifecycle.js';
import { loadProfiles, lowerTrimmed, requireProfile, resolveToken, trimmed } from './cli-tunnel-profiles.js';
import { getDefaultCloudflaredConfigPath, isReadableRegularFile } from './cli-tunnel-utils.js';
import {
  boldText,
  intro,
  outro,
  log,
  createSpinner,
  isQuietMode,
  printResult,
  logStatus,
  formatProviderWithIcon,
} from '../cli-output.js';

/** What keeps each tunnel mode from starting with these options, as `[{ mode, ready, blockers }]`. */
function checkModes(options, profiles) {
  const wanted = lowerTrimmed(options.mode);
  const hasProfile = profiles.some((entry) => entry.mode === 'managed-remote');
  const configPath = options.configPath || getDefaultCloudflaredConfigPath();
  const blockers = {
    'managed-remote': hasProfile ? [] : [
      ...(trimmed(options.hostname) ? [] : ['No hostname. Pass --hostname <host> or save a tunnel profile.']),
      ...(resolveToken(options) ? [] : ['No token. Pass --token-file <path> or save a tunnel profile.']),
    ],
    'managed-local': isReadableRegularFile(configPath) ? [] : [`Config file not found: ${configPath}. Pass --config <path>.`],
  };
  return Object.entries(blockers)
    .filter(([mode]) => !wanted || mode === wanted)
    .map(([mode, found]) => ({ mode, ready: found.length === 0, blockers: found }));
}

/** Asks the servers in turn whether cloudflared works. Returns the first answer, or why there was none. */
async function checkProvider(ports) {
  let failure;
  for (const port of ports) {
    try {
      const { response, body } = await requestJson(port, '/api/pichamber/tunnel/check', { timeoutMs: 10000 });
      if (response.ok && typeof body?.available === 'boolean') return { check: body };
      failure ??= `port ${port}: ${body?.error || `check ${response.status}`}`;
    } catch (error) {
      failure ??= `port ${port}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return { check: null, failure };
}

function quietLines(cliPorts, check, failure, modes) {
  const lines = [`cli-ports ${cliPorts.join(',') || 'none'}`];
  if (check) {
    lines.push(`provider ${check.provider}`);
    if (!check.available) lines.push(`blocker ${check.provider} ${check.message}`);
    for (const { mode, ready, blockers } of modes) {
      lines.push(ready ? `mode ${mode} ready` : `mode ${mode} not-ready ${blockers.length}`);
      lines.push(...blockers.map((blocker) => `blocker ${mode} ${blocker}`));
    }
  } else if (!failure) {
    lines.push('doctor unavailable');
  }
  return lines;
}

function showReport(ports, cliPorts, check, failure, modes) {
  intro(boldText('Ports'));
  for (const { port, kind } of ports) {
    if (kind === 'cli') logStatus('success', `port ${port} — CLI (available)`);
    else logStatus('error', `port ${port} — ${kind === 'desktop' ? 'Desktop (tunneling not supported)' : 'No running instance'}`);
  }
  if (ports.some((entry) => entry.kind === 'desktop')) log.message('Only CLI instances (pichamber serve) support tunneling.');
  if (cliPorts.length === 0) {
    logStatus('warning', ports.length === 0 ? 'No running instances found' : 'No CLI instances available for tunneling', 'Start one with `pichamber serve`.');
    outro(ports.length === 0 ? 'No ports available' : 'No CLI ports available');
    return;
  }
  outro(`${cliPorts.length} CLI ${cliPorts.length === 1 ? 'port' : 'ports'} available`);
  console.log('');

  intro(boldText(check ? `Provider: ${formatProviderWithIcon(check.provider)}` : 'Provider'));
  if (!check?.available) {
    logStatus('error', check ? check.dependency : 'Provider diagnostics failed', check ? check.message : failure);
    outro(check ? '1 blocker — resolve before checking modes' : 'Failed');
    return;
  }
  logStatus('success', `${check.dependency} — ${check.version}`);
  outro('1 check passed');
  console.log('');

  intro(boldText('Modes'));
  for (const { mode, ready, blockers } of modes) {
    logStatus(ready ? 'success' : 'error', `${mode} — ${ready ? 'Ready' : 'Not ready'}`);
    for (const blocker of blockers) log.message(`  ${blocker}`);
  }
  const issues = modes.flatMap((entry) => entry.blockers).length;
  outro(issues > 0 ? `Done (${issues} ${issues === 1 ? 'issue' : 'issues'})` : 'All modes ready');
}

/** Says what a tunnel would need: a server to run on, a working provider, and settings for each mode. */
export async function tunnelDoctorCommand(options) {
  const provider = lowerTrimmed(options.provider);
  const saved = loadProfiles(options);
  const profiles = options.profile
    ? [requireProfile(saved, options.profile, provider)]
    : saved.filter((entry) => !provider || entry.provider === provider);
  const modes = checkModes(options, profiles);

  const spinner = createSpinner(options);
  spinner?.start('Running tunnel diagnostics...');
  const ports = await resolveDoctorPorts(options);
  const cliPorts = ports.filter((entry) => entry.kind === 'cli').map((entry) => entry.port);
  const { check, failure } = await checkProvider(cliPorts);
  spinner?.clear();

  if (isQuietMode(options) && failure) process.stderr.write(`doctor-error ${failure}\n`);
  printResult(options, {
    json: {
      ports: ports.map(({ port, kind }) => ({ port, type: kind === 'cli' ? 'cli' : 'desktop', available: kind === 'cli' })),
      provider: check ? {
        id: check.provider,
        checks: [{ id: 'dependency', label: check.dependency, status: check.available ? 'pass' : 'fail', detail: check.available ? check.version : check.message }],
      } : null,
      modes: check ? modes : [],
      error: failure,
    },
    quiet: quietLines(cliPorts, check, failure, modes),
    human: () => showReport(ports, cliPorts, check, failure, modes),
  });
}
