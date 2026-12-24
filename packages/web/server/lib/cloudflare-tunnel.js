import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'node:module';
import {
  createExecutableSearchEnv,
  resolveExecutableLaunchTarget,
} from './tunnels/executable-search.js';

const MANAGED_TUNNEL_STARTUP_TIMEOUT_MS = 20000;
const MANAGED_TUNNEL_LIVENESS_FALLBACK_MS = 6000;

export async function checkCloudflaredAvailable() {
  const target = resolveExecutableLaunchTarget('cloudflared');
  if (target) {
    try {
      const result = spawnSync(target.command, ['--version'], {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: target.env,
      });
      if (result.status === 0) {
        return { available: true, path: target.command, version: result.stdout.trim() };
      }
    } catch {
      // Ignore
    }
  }
  return { available: false, path: null, version: null };
}

const normalizeHostname = (value) => {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  const hostname = URL.parse(trimmed.includes('://') ? trimmed : `https://${trimmed}`)?.hostname;
  return hostname && !hostname.includes('*') ? hostname : null;
};

const READY_LOG_PATTERNS = [
  /registered tunnel connection/i,
  /connection[^\n]*registered/i,
  /starting metrics server/i,
  /connected to edge/i,
];

const MANAGED_LOCAL_CONFIG_MAX_BYTES = 256 * 1024;
const MANAGED_LOCAL_CONFIG_ALLOWED_EXTENSIONS = new Set(['.yml', '.yaml', '.json']);

const FATAL_LOG_PATTERNS = [
  /error parsing.*config/i,
  /failed to .*config/i,
  /invalid token/i,
  /unauthorized/i,
  /credentials file .* not found/i,
  /provided tunnel credentials are invalid/i,
];

/**
 * The first ingress hostname in a cloudflared config, or null. Throws when
 * cloudflared could not use the file; `label` names it in the message.
 */
function readConfigHostname(file, label) {
  let raw;
  try {
    const stats = fs.statSync(file);
    if (!stats.isFile()) throw new Error(`${label} path is not a file. Select a cloudflared config file.`);
    if (!MANAGED_LOCAL_CONFIG_ALLOWED_EXTENSIONS.has(path.extname(file).toLowerCase())) {
      throw new Error(`${label} must be a .yml, .yaml, or .json file.`);
    }
    if (stats.size === 0) throw new Error(`${label} file is empty.`);
    if (stats.size > MANAGED_LOCAL_CONFIG_MAX_BYTES) {
      throw new Error(`${label} file is too large (max ${MANAGED_LOCAL_CONFIG_MAX_BYTES} bytes).`);
    }
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (!error.code) throw error;
    throw new Error(error.code === 'ENOENT'
      ? `${label} file was not found. Select a valid cloudflared config file.`
      : `${label} file is not readable. Check file permissions and try again.`);
  }
  let parsed;
  try {
    // Loaded when a tunnel config is read, not at server startup.
    parsed = createRequire(import.meta.url)('yaml').parse(raw);
  } catch {
    throw new Error('Managed local tunnel config is invalid. Use a valid cloudflared YAML/JSON config file.');
  }
  const ingress = Array.isArray(parsed?.ingress) ? parsed.ingress : [];
  return ingress.map((rule) => normalizeHostname(rule?.hostname)).find(Boolean) ?? null;
}

const getDefaultCloudflaredConfigPath = () => path.join(os.homedir(), '.cloudflared', 'config.yml');

/** Resolves once cloudflared's own output, or its staying alive, says the tunnel is up. Rejects when `signal` aborts first. */
const waitForManagedTunnelReady = (child, modeLabel, signal) => new Promise((resolve, reject) => {
  let sawOutput = false;
  let isPortTaken = false;

  const settle = (error) => {
    clearTimeout(fallbackTimer);
    clearTimeout(hardTimeout);
    signal.removeEventListener('abort', cancel);
    child.stdout.off('data', inspectChunk);
    child.stderr.off('data', inspectChunk);
    if (error) reject(error);
    else resolve();
  };

  const inspectChunk = (chunk) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean)) {
      sawOutput = true;
      isPortTaken ||= /address already in use/i.test(line);
      if (READY_LOG_PATTERNS.some((pattern) => pattern.test(line))) return settle();
      if (FATAL_LOG_PATTERNS.some((pattern) => pattern.test(line))) {
        return settle(new Error(`Cloudflared failed to start ${modeLabel}: ${line}`));
      }
    }
  };

  const cancel = () => settle(new Error('The tunnel was stopped before it was up'));
  signal.addEventListener('abort', cancel);
  child.stdout.on('data', inspectChunk);
  child.stderr.on('data', inspectChunk);
  child.once('exit', (code) => settle(Object.assign(
    new Error(`Cloudflared exited while starting ${modeLabel} (code ${code ?? 'unknown'})`),
    isPortTaken ? { code: 'port_in_use' } : {},
  )));
  child.once('error', (error) => settle(new Error(`Cloudflared could not start: ${error.message}`)));
  const fallbackTimer = setTimeout(() => { if (sawOutput) settle(); }, MANAGED_TUNNEL_LIVENESS_FALLBACK_MS);
  const hardTimeout = setTimeout(() => {
    settle(new Error(`Timed out waiting for cloudflared to initialize ${modeLabel}. Check your tunnel config and credentials.`));
  }, MANAGED_TUNNEL_STARTUP_TIMEOUT_MS);
});

/** Run cloudflared until its tunnel is up. `ended` resolves once it is gone. */
const runCloudflared = async ({ binaryPath, args, publicUrl, modeLabel, signal }) => {
  const child = spawn(binaryPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...createExecutableSearchEnv(), CF_TELEMETRY_DISABLE: '1' },
  });
  // Drained without logging: it can hold sensitive output.
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => process.stderr.write(chunk));
  const ended = new Promise((resolve) => {
    child.on('error', (error) => {
      console.error(`Cloudflared error: ${error.message}`);
      resolve();
    });
    child.on('exit', resolve);
  });
  const stop = () => { child.kill('SIGINT'); };
  try {
    await waitForManagedTunnelReady(child, modeLabel, signal);
  } catch (error) {
    stop();
    throw error;
  }
  return { publicUrl, stop, ended };
};

export async function startCloudflareManagedRemoteTunnel({ binaryPath, token, hostname, signal }) {
  // A file, because a token in the arguments shows in the process list.
  const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-cf-token-'));
  const tokenFile = path.join(tokenDir, 'token');
  fs.writeFileSync(tokenFile, token, { encoding: 'utf8', mode: 0o600 });
  const removeToken = () => fs.rmSync(tokenDir, { recursive: true, force: true });
  try {
    const tunnel = await runCloudflared({
      binaryPath,
      args: ['tunnel', 'run', '--token-file', tokenFile],
      publicUrl: `https://${hostname.toLowerCase()}`,
      modeLabel: 'managed-remote tunnel',
      signal,
    });
    void tunnel.ended.then(removeToken);
    return { ...tunnel, stop: () => { tunnel.stop(); removeToken(); } };
  } catch (error) {
    removeToken();
    throw error;
  }
}

/** `configPath` '' means cloudflared's own default config. */
export async function startCloudflareManagedLocalTunnel({ binaryPath, configPath, hostname, signal }) {
  const effectiveConfigPath = configPath || getDefaultCloudflaredConfigPath();
  const configHostname = readConfigHostname(effectiveConfigPath, `Managed local tunnel${configPath ? '' : ' default'} config`);
  const resolvedHost = normalizeHostname(hostname) || configHostname;
  if (!resolvedHost) {
    throw new Error('Managed local tunnel hostname is required (use --tunnel-hostname or add an ingress hostname to the cloudflared config)');
  }
  return runCloudflared({
    binaryPath,
    args: ['tunnel', ...(configPath ? ['--config', configPath] : []), 'run'],
    publicUrl: `https://${resolvedHost}`,
    modeLabel: 'managed-local tunnel',
    signal,
  });
}
