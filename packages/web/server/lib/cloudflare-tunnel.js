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
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = trimmed.includes('://') ? new URL(trimmed) : new URL(`https://${trimmed}`);
    const hostname = parsed.hostname.trim().toLowerCase();
    if (!hostname || hostname.includes('*')) {
      return null;
    }
    return hostname;
  } catch {
    return null;
  }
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

function assertReadableFile(filePath, contextLabel) {
  let stats;
  try {
    stats = fs.statSync(filePath);
  } catch {
    throw new Error(`${contextLabel} file was not found. Select a valid cloudflared config file.`);
  }

  if (!stats.isFile()) {
    throw new Error(`${contextLabel} path is not a file. Select a cloudflared config file.`);
  }

  const extension = path.extname(filePath).toLowerCase();
  if (!MANAGED_LOCAL_CONFIG_ALLOWED_EXTENSIONS.has(extension)) {
    throw new Error(`${contextLabel} must be a .yml, .yaml, or .json file.`);
  }

  if (stats.size <= 0) {
    throw new Error(`${contextLabel} file is empty.`);
  }
  if (stats.size > MANAGED_LOCAL_CONFIG_MAX_BYTES) {
    throw new Error(`${contextLabel} file is too large (max ${MANAGED_LOCAL_CONFIG_MAX_BYTES} bytes).`);
  }

  try {
    fs.accessSync(filePath, fs.constants.R_OK);
  } catch {
    throw new Error(`${contextLabel} file is not readable. Check file permissions and try again.`);
  }
}

/** The first ingress hostname in a cloudflared config, or null. Throws when the file cannot be used. */
function readConfigHostname(configPath) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch {
    throw new Error('Could not read the managed local tunnel config file. Check that the file exists and is accessible.');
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

async function waitForManagedTunnelReady(child, { modeLabel }) {
  await new Promise((resolve, reject) => {
    let settled = false;
    let sawOutput = false;

    const finish = (handler, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(fallbackTimer);
      clearTimeout(hardTimeout);
      child.stdout.off('data', inspectChunk);
      child.stderr.off('data', inspectChunk);
      child.off('exit', onExit);
      handler(value);
    };

    const inspectChunk = (chunk) => {
      const text = chunk.toString('utf8');
      if (text.trim().length > 0) {
        sawOutput = true;
      }
      const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      for (const line of lines) {
        if (READY_LOG_PATTERNS.some((pattern) => pattern.test(line))) {
          finish(resolve, null);
          return;
        }
        if (FATAL_LOG_PATTERNS.some((pattern) => pattern.test(line))) {
          finish(reject, new Error(`Cloudflared failed to start ${modeLabel}: ${line}`));
          return;
        }
      }
    };

    const onExit = (code) => {
      finish(reject, new Error(`Cloudflared exited while starting ${modeLabel} (code ${code ?? 'unknown'})`));
    };

    child.stdout.on('data', inspectChunk);
    child.stderr.on('data', inspectChunk);
    child.once('exit', onExit);
    child.once('error', (error) => finish(reject, new Error(`Cloudflared could not start: ${error.message}`)));

    const fallbackTimer = setTimeout(() => {
      if (sawOutput) {
        finish(resolve, null);
      }
    }, MANAGED_TUNNEL_LIVENESS_FALLBACK_MS);

    const hardTimeout = setTimeout(() => {
      finish(reject, new Error(`Timed out waiting for cloudflared to initialize ${modeLabel}. Check your tunnel config and credentials.`));
    }, MANAGED_TUNNEL_STARTUP_TIMEOUT_MS);
  });
}

/** Run cloudflared until its tunnel is up. `onEnd` runs once it is gone or could not start. */
const runCloudflared = async ({ binaryPath, args, publicUrl, modeLabel, onEnd = () => {} }) => {
  const child = spawn(binaryPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...createExecutableSearchEnv(), CF_TELEMETRY_DISABLE: '1' },
  });
  // Drained without logging: it can hold sensitive output.
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => process.stderr.write(chunk));
  child.on('error', (error) => {
    console.error(`Cloudflared error: ${error.message}`);
    onEnd();
  });
  child.on('exit', onEnd);
  const stop = () => {
    child.kill('SIGINT');
    onEnd();
  };
  try {
    await waitForManagedTunnelReady(child, { modeLabel });
  } catch (error) {
    stop();
    throw error;
  }
  return { publicUrl, stop };
};

export async function startCloudflareManagedRemoteTunnel({ binaryPath, token, hostname }) {
  // A file, because a token in the arguments shows in the process list.
  const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-cf-token-'));
  const tokenFile = path.join(tokenDir, 'token');
  fs.writeFileSync(tokenFile, token, { encoding: 'utf8', mode: 0o600 });
  return runCloudflared({
    binaryPath,
    args: ['tunnel', 'run', '--token-file', tokenFile],
    publicUrl: `https://${hostname.toLowerCase()}`,
    modeLabel: 'managed-remote tunnel',
    onEnd: () => fs.rmSync(tokenDir, { recursive: true, force: true }),
  });
}

/** `configPath` '' means cloudflared's own default config. */
export async function startCloudflareManagedLocalTunnel({ binaryPath, configPath, hostname }) {
  const effectiveConfigPath = configPath || getDefaultCloudflaredConfigPath();
  assertReadableFile(effectiveConfigPath, configPath ? 'Managed local tunnel config' : 'Managed local tunnel default config');
  const configHostname = readConfigHostname(effectiveConfigPath);
  const resolvedHost = normalizeHostname(hostname) || configHostname;
  if (!resolvedHost) {
    throw new Error('Managed local tunnel hostname is required (use --tunnel-hostname or add an ingress hostname to the cloudflared config)');
  }
  return runCloudflared({
    binaryPath,
    args: ['tunnel', ...(configPath ? ['--config', configPath] : []), 'run'],
    publicUrl: `https://${resolvedHost}`,
    modeLabel: 'managed-local tunnel',
  });
}
