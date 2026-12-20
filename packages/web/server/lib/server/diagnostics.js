import { execFile } from 'node:child_process';

import { getPackageManagerProbeSpawn } from '../package-manager.js';
import { findExecutableOnPath } from '../tunnels/executable-search.js';
import { isSupportedBunVersion, isSupportedNodeVersion } from './runtime-requirements.js';

export const PROBE_TIMEOUT_MS = 2_000;

const MIN_NODE_VERSION = '22.19.0';
const MIN_BUN_VERSION = '1.4.0';
const MAX_VERSION_LEN = 32;
const SANDBOX_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const VERSION_TOKEN_RE = /\b\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?\b/;

/**
 * Extract only a clean version token from tool stdout so paths, usernames,
 * or unexpected stderr/stdout text never leave the server.
 */
export function parseVersionToken(stdout) {
  if (typeof stdout !== 'string') return null;
  const match = VERSION_TOKEN_RE.exec(stdout);
  if (!match) return null;
  return match[0].slice(0, MAX_VERSION_LEN);
}

/**
 * Normalize `git config --get` values against an explicit allowlist so
 * unexpected config strings never leave the server.
 */
export function normalizeGitConfigValue(key, rawValue, exitCode) {
  if (exitCode === 1) return 'unset';
  if (exitCode !== 0 || typeof rawValue !== 'string') return null;
  const normalized = rawValue.trim().toLowerCase();
  if (!normalized) return 'unset';
  if (key === 'core.longpaths') {
    if (normalized === 'true' || normalized === 'false') return normalized;
    return 'other';
  }
  if (key === 'core.autocrlf') {
    if (normalized === 'true' || normalized === 'false' || normalized === 'input') return normalized;
    return 'other';
  }
  return 'other';
}

/**
 * Summarize Windows `PATHEXT` presence without echoing raw environment text.
 */
export function inspectPathExt(env = process.env) {
  const raw = env?.PATHEXT ?? env?.PathExt ?? env?.pathext ?? '';
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { status: 'ok', hasExe: false, hasCmd: false, hasBat: false };
  }
  const exts = new Set(
    raw
      .split(';')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean)
      .map((entry) => (entry.startsWith('.') ? entry : `.${entry}`)),
  );
  return {
    status: 'ok',
    hasExe: exts.has('.exe'),
    hasCmd: exts.has('.cmd'),
    hasBat: exts.has('.bat'),
  };
}

const defaultExecFile = (command, args, options) => new Promise((resolve) => {
  try {
    execFile(command, args, options, (error, stdout) => {
      if (error) {
        const timedOut = Boolean(error.killed) || error.code === 'ETIMEDOUT';
        const exitCode = typeof error.code === 'number' ? error.code : null;
        resolve({ ok: false, timedOut, exitCode, stdout: typeof stdout === 'string' ? stdout : '', errorCode: typeof error.code === 'string' ? error.code : null });
        return;
      }
      resolve({ ok: true, timedOut: false, exitCode: 0, stdout: typeof stdout === 'string' ? stdout : '', errorCode: null });
    });
  } catch (error) {
    resolve({ ok: false, timedOut: false, exitCode: null, stdout: '', errorCode: typeof error?.code === 'string' ? error.code : 'SPAWN_ERROR' });
  }
});

const probeToolVersion = async (name, { env, platform, findExecutable, execFn, timeoutMs }) => {
  const resolved = findExecutable(name, { env, platform });
  if (!resolved) {
    return { status: 'missing' };
  }
  const probe = platform === 'win32'
    ? getPackageManagerProbeSpawn(resolved, ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 64 * 1024,
    })
    : {
      command: resolved,
      args: ['--version'],
      options: {
        encoding: 'utf8',
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
      },
    };
  if (!probe) {
    return { status: 'error', code: 'PROBE_FAILED' };
  }
  const result = await execFn(probe.command, probe.args, probe.options);
  if (result.timedOut) {
    return { status: 'error', code: 'TIMEOUT' };
  }
  if (!result.ok) {
    return { status: 'error', code: result.errorCode === 'ENOENT' ? 'MISSING' : 'PROBE_FAILED' };
  }
  const version = parseVersionToken(result.stdout);
  if (!version) {
    return { status: 'error', code: 'UNPARSEABLE_VERSION' };
  }
  return { status: 'ok', version };
};

const probeGitConfig = async (key, { env, platform, findExecutable, execFn, timeoutMs }) => {
  const gitPath = findExecutable('git', { env, platform });
  if (!gitPath) {
    return { status: 'error', code: 'GIT_MISSING' };
  }
  const result = await execFn(gitPath, ['config', '--get', key], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024,
  });
  if (result.timedOut) {
    return { status: 'error', code: 'TIMEOUT' };
  }
  const value = normalizeGitConfigValue(key, result.stdout, result.exitCode);
  if (value === null) {
    return { status: 'error', code: 'PROBE_FAILED' };
  }
  return { status: 'ok', value };
};

const readRuntimeInfo = (host = globalThis, proc = process) => {
  const isBun = typeof host?.Bun !== 'undefined';
  if (isBun) {
    const rawVersion = typeof host.Bun.version === 'string' ? host.Bun.version.trim().replace(/^v/, '') : 'unknown';
    return {
      kind: 'bun',
      version: rawVersion || 'unknown',
      supported: isSupportedBunVersion(rawVersion),
      minimum: MIN_BUN_VERSION,
    };
  }
  const rawVersion = typeof proc?.version === 'string' ? proc.version.trim().replace(/^v/, '') : 'unknown';
  return {
    kind: 'node',
    version: rawVersion || 'unknown',
    supported: isSupportedNodeVersion(rawVersion),
    minimum: MIN_NODE_VERSION,
  };
};

const readSandboxSummary = async (getSandboxLaunchers) => {
  if (typeof getSandboxLaunchers !== 'function') {
    return { status: 'unknown' };
  }
  try {
    const launchers = await getSandboxLaunchers();
    if (!Array.isArray(launchers) || launchers.length === 0) {
      return { status: 'unknown' };
    }
    const primary = launchers[0];
    if (primary?.available === true) {
      return { status: 'available' };
    }
    const reason = typeof primary?.reason === 'string' && SANDBOX_CODE_RE.test(primary.reason)
      ? primary.reason
      : undefined;
    return { status: 'unavailable', ...(reason ? { reason } : {}) };
  } catch {
    return { status: 'unknown' };
  }
};

/**
 * Collect read-only, redacted server diagnostics on demand.
 * Never includes tokens, secrets, tunnel/public URLs, usernames, LAN IPs, or
 * filesystem paths. Each probe runs independently with a bounded timeout so a
 * single failure never blanks out the rest of the report.
 */
export async function collectServerDiagnostics({
  pichamberVersion = 'unknown',
  piVersion = null,
  deploymentKind = 'host',
  platform = process.platform,
  arch = process.arch,
  distribution = null,
  env = process.env,
  getLiveDaemonCount = () => null,
  getSandboxLaunchers = null,
  findExecutable = findExecutableOnPath,
  execFn = defaultExecFile,
  timeoutMs = PROBE_TIMEOUT_MS,
  globalRef = globalThis,
  proc = process,
  now = () => new Date(),
} = {}) {
  const probeDeps = { env, platform, findExecutable, execFn, timeoutMs };
  const [git, npm, gh, nono, sandbox, windowsChecks] = await Promise.all([
    probeToolVersion('git', probeDeps),
    probeToolVersion('npm', probeDeps),
    probeToolVersion('gh', probeDeps),
    probeToolVersion('nono', probeDeps),
    readSandboxSummary(getSandboxLaunchers),
    platform === 'win32'
      ? Promise.all([
        probeGitConfig('core.longpaths', probeDeps),
        probeGitConfig('core.autocrlf', probeDeps),
      ])
      : Promise.resolve(null),
  ]);

  let liveCount = null;
  try {
    const rawCount = getLiveDaemonCount();
    if (typeof rawCount === 'number' && Number.isInteger(rawCount) && rawCount >= 0) {
      liveCount = rawCount;
    }
  } catch {
    liveCount = null;
  }

  return {
    generatedAt: now().toISOString(),
    server: {
      pichamberVersion: typeof pichamberVersion === 'string' && pichamberVersion.trim() ? pichamberVersion.trim() : 'unknown',
      piVersion: typeof piVersion === 'string' && piVersion.trim() ? piVersion.trim() : null,
      deploymentKind: deploymentKind === 'docker' ? 'docker' : 'host',
      platform: typeof platform === 'string' && platform.trim() ? platform.trim() : 'unknown',
      arch: typeof arch === 'string' && arch.trim() ? arch.trim() : 'unknown',
      ...(platform === 'linux' && typeof distribution === 'string' && distribution.trim()
        ? { distribution: distribution.trim() }
        : {}),
      runtime: readRuntimeInfo(globalRef, proc),
    },
    tools: { git, npm, gh, nono },
    daemons: { liveCount, sandbox },
    ...(platform === 'win32' && windowsChecks
      ? {
        windows: {
          longPaths: windowsChecks[0],
          autocrlf: windowsChecks[1],
          pathExt: inspectPathExt(env),
        },
      }
      : {}),
  };
}
