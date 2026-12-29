import { execFile } from 'node:child_process';

import { NONO_PROBE_ENV } from '../pi/sandbox/nono-launcher.js';
import { findExecutableOnPath } from '../tunnels/executable-search.js';
import {
  isSupportedBunVersion,
  isSupportedNodeVersion,
  MIN_BUN_VERSION_STRING,
  MIN_NODE_VERSION_STRING,
} from './runtime-requirements.js';
import { toSpawnable } from './windows-command.js';

const CHECK_TIMEOUT_MS = 2_000;
const SANDBOX_REASON = /^[A-Z][A-Z0-9_]{1,63}$/;
const VERSION = /\b\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?\b/;
const MAX_VERSION_CHARS = 32;

// The report is made to be shared, so a value leaves this file only as a
// version, one of a few known words, or a code, never as the text a tool
// printed.
const failed = (code) => ({ status: 'error', code });
const readVersion = (text) => text.match(VERSION)?.[0].slice(0, MAX_VERSION_CHARS);
const known = (value, values) => {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return 'unset';
  return values.includes(normalized) ? normalized : 'other';
};

/** What a promise gives, or `late` once the time is up. */
const within = async (timeoutMs, promise, late) => {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs, late); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/** Runs a tool. Resolves `{ code, stdout }`, where `code` is the exit code, or the name of the failure. */
const runTool = ({ command, args, options }, { env, timeoutMs }) => within(timeoutMs, new Promise((resolve) => {
  execFile(command, args, {
    ...options, env, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024, timeout: timeoutMs, killSignal: 'SIGKILL',
  }, (error, stdout) => resolve({ code: error ? error.code ?? 'TIMEOUT' : 0, stdout }));
}), { code: 'TIMEOUT', stdout: '' });

const readRuntime = ({ bun, node }) => (bun
  ? { kind: 'bun', version: bun, supported: isSupportedBunVersion(bun), minimum: MIN_BUN_VERSION_STRING }
  : { kind: 'node', version: node, supported: isSupportedNodeVersion(node), minimum: MIN_NODE_VERSION_STRING });

const describeSandbox = (launcher) => {
  if (!launcher) return { status: 'unknown' };
  if (launcher.available) return { status: 'available', limitsAccepted: launcher.limitsAccepted === false ? false : undefined };
  return { status: 'unavailable', reason: SANDBOX_REASON.test(launcher.reason) ? launcher.reason : undefined };
};

const readPathExt = (env) => {
  const name = Object.keys(env).find((key) => key.toUpperCase() === 'PATHEXT');
  const extensions = (env[name] ?? '').toLowerCase().split(';').map((extension) => extension.trim());
  return { status: 'ok', hasExe: extensions.includes('.exe'), hasCmd: extensions.includes('.cmd'), hasBat: extensions.includes('.bat') };
};

/**
 * What a bug report needs to know about this server: versions, tools, and how
 * many daemons run. No secrets, addresses, names or paths. Every check runs on
 * its own within a time limit, so one that fails leaves the others.
 */
export async function collectServerDiagnostics({
  pichamberVersion,
  piVersion,
  deploymentKind,
  offlineMode = false,
  distribution,
  getLiveDaemonCount,
  getSandboxLaunchers,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  versions = process.versions,
  findExecutable = findExecutableOnPath,
  run = runTool,
  timeoutMs = CHECK_TIMEOUT_MS,
}) {
  const ask = async (name, args, extraEnv) => {
    const file = findExecutable(name, { env, platform });
    if (!file) return null;
    const spawnable = toSpawnable(file, args, { platform, env });
    return spawnable ? run(spawnable, { env: { ...env, ...extraEnv }, timeoutMs }) : { code: 'UNSAFE', stdout: '' };
  };

  const readToolVersion = async (name, extraEnv) => {
    const result = await ask(name, ['--version'], extraEnv);
    if (!result) return { status: 'missing' };
    if (result.code !== 0) return failed({ TIMEOUT: 'TIMEOUT', ENOENT: 'MISSING' }[result.code] ?? 'PROBE_FAILED');
    const version = readVersion(result.stdout);
    return version ? { status: 'ok', version } : failed('UNPARSEABLE_VERSION');
  };

  const readGitConfig = async (key, values) => {
    const result = await ask('git', ['config', '--get', key]);
    if (!result) return failed('GIT_MISSING');
    // Git exits with 1 for a key that is not set.
    if (result.code === 1) return { status: 'ok', value: 'unset' };
    if (result.code !== 0) return failed(result.code === 'TIMEOUT' ? 'TIMEOUT' : 'PROBE_FAILED');
    return { status: 'ok', value: known(result.stdout, values) };
  };

  const readSandbox = async () => {
    try {
      const launchers = await within(timeoutMs, getSandboxLaunchers(), 'late');
      return launchers === 'late' ? { status: 'unknown', reason: 'TIMEOUT' } : describeSandbox(launchers?.[0]);
    } catch {
      return { status: 'unknown' };
    }
  };

  const [git, npm, gh, nono, sandbox, liveCount, windows] = await Promise.all([
    readToolVersion('git'),
    readToolVersion('npm'),
    readToolVersion('gh'),
    platform === 'linux' || platform === 'darwin' ? readToolVersion('nono', NONO_PROBE_ENV) : { status: 'missing' },
    readSandbox(),
    within(timeoutMs, getLiveDaemonCount(), null).catch(() => null),
    platform === 'win32'
      ? Promise.all([readGitConfig('core.longpaths', ['true', 'false']), readGitConfig('core.autocrlf', ['true', 'false', 'input'])])
        .then(([longPaths, autocrlf]) => ({ longPaths, autocrlf, pathExt: readPathExt(env) }))
      : undefined,
  ]);

  return {
    generatedAt: new Date().toISOString(),
    server: {
      pichamberVersion,
      piVersion,
      deploymentKind,
      offlineMode: Boolean(offlineMode),
      platform,
      arch,
      distribution: platform === 'linux' && distribution ? distribution : undefined,
      runtime: readRuntime(versions),
    },
    tools: { git, npm, gh, nono },
    daemons: { liveCount, sandbox },
    windows,
  };
}
