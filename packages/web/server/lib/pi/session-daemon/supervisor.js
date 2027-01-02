import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn as spawnChildProcess } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { chmod, lstat, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { resolvePiChamberDataDir } from '../../pichamber-data-dir.js';
import { CrossProcessLockError, readSmallRegularFile, withCrossProcessLock } from '../../server/cross-process-lock.js';
import { isRecordedProcess, readProcessStart } from '../../server/process-identity.js';
import { resolveServerProfile } from '../../server/server-profile.js';
import { exceedsUnixSocketPathLimit, maxUnixSocketPathBytes, resolvePiSessionDaemonPaths } from './daemon-paths.js';
import { requestSessionDaemon, SessionDaemonClientError, subscribeSessionDaemon } from './ipc-client.js';
import { isId, isLocalSessionDaemonEndpoint, SESSION_DAEMON_PROTOCOL_VERSION as PROTOCOL_VERSION } from './ipc-protocol.js';
import { createLauncherRecord, readProcessIdentityFor } from './launcher-record.js';

const OPERATION_TIMEOUT_MS = 5_000;
const DAEMON_READY_TIMEOUT_MS = 15_000;
// A sandbox daemon starts the same Node process behind nono's setup and its
// network proxy. On a slow machine two of them starting together took over
// 15 s; the start still fails closed, it only waits longer.
const SANDBOX_DAEMON_READY_TIMEOUT_MS = 45_000;
const RETRY_DELAY_MS = 100;
const DAEMON_ENTRYPOINT = fileURLToPath(new URL('./daemon-process.js', import.meta.url));
/** The daemon refused to start over a session file; starting it again does not help. */
const PERMANENT_FAILURES = new Set(['MALFORMED_SESSION_JSONL', 'SESSION_JSONL_UNREADABLE']);
/** An earlier daemon is still there: never start another beside it. */
const STOP_FAILURES = new Set(['DAEMON_STOP_FAILED', 'DAEMON_STOP_TIMEOUT', 'DAEMON_OWNERSHIP_MISMATCH', 'DAEMON_PROFILE_IN_USE']);

class PiSessionDaemonUnavailableError extends Error {
  constructor(code = 'DAEMON_UNAVAILABLE', message = 'The Pi session daemon is unavailable.') {
    super(message);
    this.code = code;
  }
}

const endpointTooLongError = (
  code,
  platform,
  { endpointOverrideTooLong = false, runtimeDirTooLong = false, hasRuntimeDirOverride = false } = {},
) => {
  const runtimeAdvice = hasRuntimeDirOverride
    ? 'set a shorter XDG_RUNTIME_DIR (or unset it if PICHAMBER_DATA_DIR fits)'
    : 'set a shorter PICHAMBER_DATA_DIR or XDG_RUNTIME_DIR';
  const advice = endpointOverrideTooLong && runtimeDirTooLong
    ? `Shorten or unset PICHAMBER_PI_SESSION_DAEMON_ENDPOINT and ${runtimeAdvice}.`
    : endpointOverrideTooLong
      ? 'Shorten or unset PICHAMBER_PI_SESSION_DAEMON_ENDPOINT.'
      : `${runtimeAdvice[0].toUpperCase()}${runtimeAdvice.slice(1)}.`;
  return new PiSessionDaemonUnavailableError(
    code,
    `The Pi session daemon socket path exceeds the ${maxUnixSocketPathBytes(platform)}-byte Unix socket limit. ${advice}`,
  );
};

const isUnreachable = (error) => error instanceof SessionDaemonClientError
  && (error.code === 'DAEMON_CONNECTION_REFUSED' || error.code === 'DAEMON_UNAVAILABLE');

/** What a caller sees for any failure to reach the daemon. */
const toUnavailable = (error) => {
  if (error instanceof PiSessionDaemonUnavailableError) return error;
  return new PiSessionDaemonUnavailableError(error instanceof SessionDaemonClientError && !isUnreachable(error) ? error.code : undefined);
};

/** Take a failure the caller expects, and pass on any other error. */
const allowUnavailable = (error) => {
  if (!(error instanceof PiSessionDaemonUnavailableError)) throw error;
};

const unavailableResult = (code) => ({ state: 'unavailable', protocolVersion: PROTOCOL_VERSION, error: { code } });
const readyResult = ({ capabilities, streamEpoch }, extra) => ({
  state: 'ready',
  ...extra,
  protocolVersion: PROTOCOL_VERSION,
  capabilities: capabilities ?? [],
  ...(streamEpoch ? { streamEpoch } : {}),
});

/** The state file as daemon-process.js writes it, for a daemon that is ready or that `failed`. */
const isStateRecord = (state) => state?.protocolVersion === PROTOCOL_VERSION
  && Number.isInteger(state.pid) && state.pid > 0
  && typeof state.endpoint === 'string'
  && isId(state.profileKey)
  && typeof (state.state === 'failed' ? state.error?.code : state.startedAt) === 'string';

// The server's own settings stay out of a sandbox: its UI password, JWT
// secret and tunnel token would let sandboxed code sign in to this server and
// run anything through it, and a shared endpoint override would point the
// sandbox at the main daemon's socket. Only what a daemon reads is kept, so a
// server variable added later is left out unless it is listed here.
const SANDBOX_KEPT_PICHAMBER_ENV = new Set(['PICHAMBER_DATA_DIR', 'PICHAMBER_PI_AGENT_DIR']);
const sandboxDaemonEnv = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => (
  !name.toUpperCase().startsWith('PICHAMBER_') || SANDBOX_KEPT_PICHAMBER_ENV.has(name)
)));
const isEnvFlagEnabled = (value) => value === true || value === 1
  || (typeof value === 'string' && ['1', 'true'].includes(value.trim().toLowerCase()));
const isPiOfflineEnv = (value) => typeof value === 'string'
  && ['1', 'true', 'yes'].includes(value.trim().toLowerCase());
const isDaemonBusy = (health) => (typeof health?.busySessions === 'number'
  ? health.busySessions > 0
  : (health?.residentSessions ?? 0) > 0);
const DEFAULT_IDLE_REPLACE_POLL_MS = 1_000;

const chmodIfPossible = async (filePath, mode) => {
  try {
    // A sandbox daemon can write its own profile folder; chmod follows a
    // symlink, so one planted here must not reach the file it points at.
    if (!(await lstat(filePath)).isSymbolicLink()) await chmod(filePath, mode);
  } catch {
    // Windows and some filesystems reject POSIX mode bits; the lock or
    // credential still exists and must remain usable.
  }
};

const makePrivateDir = async (directory) => {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmodIfPossible(directory, 0o700);
};

/**
 * Starts, reuses, reaches and stops the one session daemon of a server
 * profile. The daemon is a detached process that outlives the server; its
 * state file says which process it is, and its credential is read only by
 * this process and the daemon, never passed to a browser or logged.
 */
export const createPiSessionDaemonSupervisor = ({
  env = process.env,
  cwd = process.cwd(),
  dataDir = resolvePiChamberDataDir({ env }),
  platform = process.platform,
  processLike = process,
  request = requestSessionDaemon,
  spawn = spawnChildProcess,
  wait = delay,
  startupTimeoutMs = OPERATION_TIMEOUT_MS,
  daemonReadyTimeoutMs = DAEMON_READY_TIMEOUT_MS,
  port,
  runtime,
  version,
  offline = false,
  idleReplacePollMs = DEFAULT_IDLE_REPLACE_POLL_MS,
  profile = resolveServerProfile({ env, port, runtime, version }),
  // Starts the daemon command through a sandbox. Such a daemon can forge
  // everything it writes itself (see daemon-paths.js).
  launch,
  leaseAgentDir,
  leaseScope,
  runtimeName,
  readProcessIdentity = readProcessIdentityFor(platform),
  readStart = readProcessStart,
  // Runs after every successful health probe, before the request it precedes,
  // with a `request` that talks to that daemon directly. Its errors are
  // dropped: it must never fail the caller's request.
  onDaemonReady,
} = {}) => {
  const paths = resolvePiSessionDaemonPaths({ env, dataDir, platform, profile, runtimeName, isLaunched: Boolean(launch) });
  if (!isLocalSessionDaemonEndpoint(paths.endpoint, platform)) throw new PiSessionDaemonUnavailableError('INVALID_DAEMON_ENDPOINT');
  // A long data folder, XDG_RUNTIME_DIR, or endpoint override can push either
  // `daemon.sock` or the slightly longer `open-url.sock` past the OS Unix
  // socket address limit, where listen() fails with EINVAL/EADDRINUSE instead
  // of a clear error. Refuse it up front with a stable code.
  const endpointTooLong = exceedsUnixSocketPathLimit(paths.endpoint, platform);
  const openUrlTooLong = exceedsUnixSocketPathLimit(paths.openUrlSocket, platform);
  if (endpointTooLong || openUrlTooLong) {
    const hasEndpointOverride = Boolean(env?.PICHAMBER_PI_SESSION_DAEMON_ENDPOINT?.trim());
    const hasRuntimeDirOverride = Boolean(env?.XDG_RUNTIME_DIR?.trim());
    const endpointOverrideTooLong = hasEndpointOverride && endpointTooLong;
    const runtimeDirTooLong = openUrlTooLong || (endpointTooLong && !hasEndpointOverride);
    throw endpointTooLongError(
      launch ? 'SANDBOX_ENDPOINT_TOO_LONG' : 'DAEMON_ENDPOINT_TOO_LONG',
      platform,
      { endpointOverrideTooLong, runtimeDirTooLong, hasRuntimeDirOverride },
    );
  }
  const offlineMode = offline === true || isEnvFlagEnabled(env?.PICHAMBER_OFFLINE);
  const daemonOffline = offlineMode || isPiOfflineEnv(env?.PI_OFFLINE);
  const launcher = createLauncherRecord({ file: paths.launcherFile, profileKey: paths.profileKey, readProcessIdentity });
  let startPromise = null;
  let intentionallyStopped = false;
  let pendingOfflineReplace = false;
  let offlineReplaceTimer = null;
  let offlineReplaceInFlight = null;
  // 'none', then 'running', then 'over', also when a daemon turns out to be ready without one.
  let firstStart = 'none';
  const firstStartBegan = Promise.withResolvers();

  const clearOfflineReplace = () => {
    pendingOfflineReplace = false;
    if (offlineReplaceTimer) {
      clearInterval(offlineReplaceTimer);
      offlineReplaceTimer = null;
    }
  };

  const isPidAlive = (pid) => {
    try {
      processLike.kill(pid, 0);
      return true;
    } catch (error) {
      return error?.code === 'EPERM';
    }
  };

  /**
   * Whether the daemon a state record names still runs: its pid answers and,
   * where the platform can tell, still belongs to the process that wrote the
   * record. A container numbers pids from 1 on every start, so a record left
   * by the previous one often names a pid that an unrelated process now has.
   */
  const isStateDaemonRunning = async ({ pid, pidStart, startedAt }) => (
    isPidAlive(pid) && isRecordedProcess({ pid, startId: pidStart, recordedAt: startedAt }, { readStart })
  );

  const withOperationLock = async (operation) => {
    await makePrivateDir(dirname(paths.lockFile));
    let locked = false;
    try {
      return await withCrossProcessLock(paths.lockFile, () => {
        locked = true;
        return operation();
      }, { timeoutMs: startupTimeoutMs, retryDelayMs: RETRY_DELAY_MS, processLike, wait, readStart });
    } catch (error) {
      if (locked || !(error instanceof CrossProcessLockError)) throw error;
      throw new PiSessionDaemonUnavailableError(`DAEMON_${error.code}`);
    }
  };

  // A launcher daemon writes its own state file, so it is read as hostile
  // input: never through a symlink, and never a FIFO that would block.
  const readState = async () => {
    try {
      const state = JSON.parse(await readSmallRegularFile(paths.stateFile));
      return isStateRecord(state) ? state : null;
    } catch {
      return null;
    }
  };
  const isOwnRecord = (state) => state?.endpoint === paths.endpoint && state.profileKey === paths.profileKey;

  const removeStaleState = async ({ pid }) => {
    const current = await readState();
    if (isOwnRecord(current) && current.pid === pid) await rm(paths.stateFile, { force: true });
  };

  const readCredential = async () => {
    const credential = (await readSmallRegularFile(paths.credentialFile).catch(() => '')).trim();
    if (credential.length < 32) throw new PiSessionDaemonUnavailableError('DAEMON_CREDENTIAL_UNAVAILABLE');
    return credential;
  };

  const ensureCredential = async () => {
    await makePrivateDir(paths.profileDir);
    await makePrivateDir(dirname(paths.credentialFile));
    try {
      await writeFile(paths.credentialFile, `${randomBytes(32).toString('hex')}\n`, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw new PiSessionDaemonUnavailableError('DAEMON_CREDENTIAL_UNAVAILABLE');
    }
    const credential = await readCredential();
    await chmodIfPossible(paths.credentialFile, 0o600);
    return credential;
  };

  /** Ask the daemon, within the operation timeout whatever `request` does. */
  const ask = async (credential, command, payload) => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new SessionDaemonClientError('DAEMON_UNAVAILABLE')), startupTimeoutMs);
      timer.unref();
    });
    const answer = request({ endpoint: paths.endpoint, credential, command, ...(payload ? { payload } : {}), timeoutMs: startupTimeoutMs });
    try {
      return await Promise.race([answer, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };

  /** The state and health of this profile's daemon, once both agree on which process that is. */
  const probe = async (credential) => {
    const state = await readState();
    if (!isOwnRecord(state)) throw new PiSessionDaemonUnavailableError();
    if (state.state === 'failed') throw new PiSessionDaemonUnavailableError(state.error.code);
    let health;
    try {
      const includeBusySessions = !isOfflineModeMatch({ state });
      health = await ask(credential, 'runtime.health', includeBusySessions ? { includeBusySessions: true } : undefined);
    } catch (error) {
      throw toUnavailable(error);
    }
    const isSame = health?.state === 'ready' && health.daemonPid === state.pid
      && ['profileKey', 'daemonId', 'serverInstanceId', 'serverPid', 'buildId'].every((name) => health[name] === state[name]);
    if (!isSame) throw new PiSessionDaemonUnavailableError('DAEMON_IDENTITY_MISMATCH');
    return { state, health };
  };

  // Whether a daemon runs this server's code. A development server also never
  // reuses the daemon of an earlier server instance. Claiming a daemon
  // rewrites its state, so this is asked of the state from before.
  const isCodeBuildMatch = ({ state }) => state.entrypoint === DAEMON_ENTRYPOINT
    && state.buildId === profile.buildId
    && (!profile.development || state.serverInstanceId === paths.serverInstanceId);
  const isOfflineModeMatch = ({ state }) => Boolean(state.piOffline) === daemonOffline;
  const isCurrentBuild = (info) => isCodeBuildMatch(info) && isOfflineModeMatch(info);

  // Stopping.

  const waitUntilGone = async (isRunning) => {
    const deadline = Date.now() + startupTimeoutMs;
    while (await isRunning()) {
      if (Date.now() >= deadline) throw new PiSessionDaemonUnavailableError('DAEMON_STOP_TIMEOUT');
      await wait(RETRY_DELAY_MS);
    }
  };

  /** End a process that `isRunning` identifies, and wait until it is gone. */
  const terminate = async (pid, isRunning) => {
    try {
      processLike.kill(pid, 'SIGTERM');
    } catch {
      if (await isRunning()) throw new PiSessionDaemonUnavailableError('DAEMON_STOP_FAILED');
    }
    await waitUntilGone(isRunning);
  };

  /**
   * Wait for a launcher daemon to stop, signaling only the launcher process
   * this server recorded, after confirming its identity. Under `nono run`
   * (0.82.0) that is nono's supervisor process, which forwards SIGTERM to the
   * daemon and exits after it. The process group is not signaled: the daemon
   * shares it, would get SIGTERM twice, and its handler is one-shot, so the
   * second would kill it before its own shutdown finished.
   */
  const finishLauncherStop = async (state) => {
    const record = await launcher.read();
    if (record) {
      const isRunning = () => launcher.isRunning(record);
      if (await isRunning()) await terminate(record.pid, isRunning);
      await launcher.remove(record);
    } else if (state) {
      // The record is lost: signal nothing and give the authenticated
      // shutdown time to take effect. A forged `state.pid` can only make
      // this wait time out.
      await waitUntilGone(() => isPidAlive(state.pid));
    }
    if (state) await removeStaleState(state);
  };

  /**
   * Stop a daemon that `probe` identified. It is asked first, which proves
   * ownership before anything is signaled: once a newer server instance has
   * claimed it, it refuses and must be left alone.
   */
  const askToShutDown = async (state, credential) => {
    try {
      await ask(credential, 'runtime.shutdown', { serverInstanceId: paths.serverInstanceId, daemonId: state.daemonId });
    } catch (error) {
      if (!(error instanceof SessionDaemonClientError) || isUnreachable(error)) return;
      throw new PiSessionDaemonUnavailableError(error.code === 'OWNERSHIP_MISMATCH' ? 'DAEMON_OWNERSHIP_MISMATCH' : error.code);
    }
  };

  const shutDown = async (state, credential) => {
    await askToShutDown(state, credential);
    if (launch) {
      await finishLauncherStop(state);
      return;
    }
    await terminate(state.pid, () => isPidAlive(state.pid));
    await removeStaleState(state);
  };

  // Starting.

  /**
   * Take a running daemon over from a server that has exited. The daemon saves
   * its new owner before it answers, and refuses while its server still runs.
   */
  const claimDaemon = async (credential) => {
    try {
      await ask(credential, 'runtime.claim', { serverInstanceId: paths.serverInstanceId, serverPid: processLike.pid });
    } catch (error) {
      if (!(error instanceof SessionDaemonClientError)) throw error;
      throw new PiSessionDaemonUnavailableError(error.code === 'OWNERSHIP_CONFLICT' ? 'DAEMON_PROFILE_IN_USE' : error.code);
    }
    await launcher.claim(paths.serverInstanceId);
  };

  /** Reuse the daemon that is there, or stop it when it runs other code. */
  const reuseDaemon = async (credential) => {
    try {
      const existing = await probe(credential);
      await claimDaemon(credential);
      if (isCurrentBuild(existing)) {
        clearOfflineReplace();
        return await probe(credential);
      }
      // If only the PI_OFFLINE setting differs and sessions are actively working,
      // keep serving the claimed daemon and replace it once it becomes idle.
      if (isCodeBuildMatch(existing) && !isOfflineModeMatch(existing) && isDaemonBusy(existing.health)) {
        scheduleOfflineReplace();
        return await probe(credential);
      }
      clearOfflineReplace();
      await shutDown(existing.state, credential);
    } catch (error) {
      allowUnavailable(error);
      if (STOP_FAILURES.has(error.code)) throw error;
    }
    return undefined;
  };

  /**
   * Remove a socket whose daemon is gone. It has to be this profile's, with a
   * dead owner, and refuse or never finish an authenticated request; a socket
   * that answers anything else cannot be identified and stays.
   */
  const clearEndpoint = async (state, credential) => {
    if (platform === 'win32') return;
    let entry;
    try {
      entry = await lstat(paths.endpoint);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw new PiSessionDaemonUnavailableError('DAEMON_ENDPOINT_UNREADABLE');
    }
    const isStale = state && entry.isSocket() && await ask(credential, 'runtime.health').then(() => false, isUnreachable);
    if (!isStale) throw new PiSessionDaemonUnavailableError('DAEMON_ENDPOINT_UNVERIFIED');
    await rm(paths.endpoint);
  };

  /** Clear what a dead daemon left. One that runs but does not answer stops the start. */
  const clearRemains = async (credential) => {
    const state = await readState();
    const record = await launcher.read();
    if ((state && await isStateDaemonRunning(state)) || (record && await launcher.isRunning(record))) {
      throw new PiSessionDaemonUnavailableError();
    }
    if (record) await launcher.remove(record);
    await clearEndpoint(state, credential);
    if (state) await removeStaleState(state);
  };

  const daemonArguments = () => {
    const options = {
      endpoint: paths.endpoint,
      'credential-file': paths.credentialFile,
      'state-file': paths.stateFile,
      cwd,
      'profile-key': paths.profileKey,
      'server-instance-id': paths.serverInstanceId,
      'server-pid': processLike.pid,
      'daemon-id': randomUUID(),
      runtime: profile.runtime,
      'build-id': profile.buildId,
      'agent-dir': paths.agentDir,
      'lease-agent-dir': leaseAgentDir,
      'lease-scope': leaseScope,
      'open-url-socket': paths.openUrlSocket,
      // The main daemon must stay out of the folders sandbox daemons own.
      'sandboxed-folders-file': launch ? undefined : join(paths.piDataDir, 'sandboxed-folders.json'),
    };
    return [
      DAEMON_ENTRYPOINT,
      ...Object.entries(options).filter(([, value]) => value).flatMap(([name, value]) => [`--${name}`, String(value)]),
      // A sandbox daemon may only read the real auth.json; Pi's default
      // store locks it beside the real file (read-only-auth.js).
      ...(launch ? ['--read-only-auth'] : []),
    ];
  };

  const spawnDaemon = async () => {
    let target = {
      command: processLike.execPath,
      args: daemonArguments(),
      env: {
        ...env,
        ...(offlineMode ? { PI_OFFLINE: '1' } : {}),
        ...(processLike.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      },
    };
    if (launch) {
      try {
        target = await launch({ ...target, cwd, paths });
      } catch (error) {
        throw new PiSessionDaemonUnavailableError(typeof error?.code === 'string' ? error.code : 'SANDBOX_LAUNCH_FAILED');
      }
    }
    // A log that cannot be opened only costs the daemon its log.
    let log = null;
    try { log = openSync(paths.logFile, 'a'); } catch {}
    const daemon = { hasFailed: false, hasExited: false };
    try {
      const child = spawn(target.command, target.args, {
        cwd,
        detached: platform !== 'win32',
        stdio: log === null ? 'ignore' : ['ignore', log, log],
        windowsHide: true,
        env: target.env,
      });
      child.once?.('error', () => { daemon.hasFailed = true; });
      child.once?.('exit', () => { daemon.hasExited = true; });
      child.unref();
      daemon.pid = child.pid;
    } catch {
      throw new PiSessionDaemonUnavailableError('DAEMON_SPAWN_FAILED');
    } finally {
      if (log !== null) closeSync(log);
    }
    return daemon;
  };

  const killQuietly = (pid) => {
    try { processLike.kill(pid, 'SIGTERM'); } catch { /* Already gone. */ }
  };

  const waitUntilReady = async (daemon, credential) => {
    const deadline = Date.now() + daemonReadyTimeoutMs;
    while (Date.now() < deadline) {
      // Taken before the probe: a daemon records why it failed just before it
      // ends, so only a probe begun after that is sure to read the reason.
      const hadExited = daemon.hasExited;
      try {
        return await probe(credential);
      } catch (error) {
        if (daemon.hasFailed) throw new PiSessionDaemonUnavailableError('DAEMON_SPAWN_FAILED');
        if (PERMANENT_FAILURES.has(error.code)) throw error;
        // A launcher stays as long as its daemon, so no answer will come now.
        if (launch && hadExited) throw new PiSessionDaemonUnavailableError('SANDBOX_LAUNCH_FAILED');
        await wait(RETRY_DELAY_MS);
      }
    }
    if (daemon.pid) killQuietly(daemon.pid);
    throw new PiSessionDaemonUnavailableError('DAEMON_START_TIMEOUT');
  };

  const startDaemon = async () => {
    const credential = await ensureCredential();
    const existing = await reuseDaemon(credential);
    if (existing) return readyResult(existing.health, { reused: true });

    await clearRemains(credential);
    if (platform !== 'win32') {
      await mkdir(paths.runtimeDir, { recursive: true, mode: 0o700 });
      await chmod(paths.runtimeDir, 0o700);
    }
    await makePrivateDir(dirname(paths.logFile));
    const daemon = await spawnDaemon();
    if (launch) {
      // Before waiting for the daemon, so one that never becomes ready can
      // still be found and stopped. Without its record it could not be, so
      // then it does not get to run.
      try {
        await launcher.create(daemon.pid, paths.serverInstanceId);
      } catch {
        killQuietly(daemon.pid);
        throw new PiSessionDaemonUnavailableError('DAEMON_LAUNCHER_RECORD_FAILED');
      }
    }
    return readyResult((await waitUntilReady(daemon, credential)).health, { reused: false });
  };

  const start = async () => {
    intentionallyStopped = false;
    if (startPromise) return startPromise;
    if (firstStart === 'none') {
      firstStart = 'running';
      firstStartBegan.resolve();
    }
    startPromise = withOperationLock(startDaemon);
    try {
      return await startPromise;
    } finally {
      startPromise = null;
      firstStart = 'over';
    }
  };

  const replaceWhenIdle = () => {
    if (!pendingOfflineReplace || intentionallyStopped || offlineReplaceInFlight) return offlineReplaceInFlight;
    offlineReplaceInFlight = (async () => {
      try {
        const credential = await readCredential();
        const current = await probe(credential);
        if (!isCodeBuildMatch(current) || isOfflineModeMatch(current)) {
          clearOfflineReplace();
          return;
        }
        if (isDaemonBusy(current.health)) return;
        await withOperationLock(async () => {
          if (intentionallyStopped) return;
          const lockedCredential = await readCredential();
          const locked = await probe(lockedCredential);
          if (!isCodeBuildMatch(locked) || isOfflineModeMatch(locked)) {
            clearOfflineReplace();
            return;
          }
          // Re-check under the lock in case a new turn started before we got it.
          if (isDaemonBusy(locked.health)) return;
          await shutDown(locked.state, lockedCredential);
          clearOfflineReplace();
          await startDaemon();
        });
      } catch {
        // The next poll or caller request will recover if the daemon disappeared.
      }
    })().finally(() => { offlineReplaceInFlight = null; });
    return offlineReplaceInFlight;
  };

  const scheduleOfflineReplace = () => {
    pendingOfflineReplace = true;
    if (offlineReplaceTimer || intentionallyStopped) return;
    offlineReplaceTimer = setInterval(() => {
      void replaceWhenIdle();
    }, idleReplacePollMs);
    offlineReplaceTimer.unref?.();
  };

  // Using it.

  /** The daemon, started if it is not there. A daemon that was stopped on purpose stays stopped. */
  const ensureReady = async () => {
    let credential = await readCredential();
    let ready = await probe(credential).catch((error) => {
      if (!intentionallyStopped && PERMANENT_FAILURES.has(error.code)) throw error;
    });
    const deferOfflineSwap = Boolean(ready) && isCodeBuildMatch(ready) && !isOfflineModeMatch(ready) && isDaemonBusy(ready.health);
    if (ready && (isCurrentBuild(ready) || deferOfflineSwap)) {
      if (deferOfflineSwap) scheduleOfflineReplace();
      if (firstStart === 'none') firstStart = 'over';
    } else {
      if (intentionallyStopped) throw new PiSessionDaemonUnavailableError();
      await start();
      credential = await readCredential();
      ready = await probe(credential);
    }
    const { health } = ready;
    try {
      await onDaemonReady?.({ health, request: (command, payload) => request({ endpoint: paths.endpoint, credential, command, payload }) });
    } catch { /* See onDaemonReady above. */ }
    return { credential, health };
  };

  // Never rejects: a failure is an `unavailable` answer with its code.
  const readHealth = async () => {
    try {
      return readyResult((await ensureReady()).health);
    } catch (error) {
      return unavailableResult(toUnavailable(error).code);
    }
  };

  /**
   * `waitForStart: false` (the public health route) answers DAEMON_STARTING at
   * once while the first start runs, also when this very probe begins it: on
   * a slow machine that start outlasts the browser's health deadline. Every
   * other caller, and every later start, waits.
   */
  const health = async ({ waitForStart = true } = {}) => {
    if (waitForStart || firstStart === 'over') return readHealth();
    const starting = firstStartBegan.promise.then(() => unavailableResult('DAEMON_STARTING'));
    return firstStart === 'running' ? starting : Promise.race([readHealth(), starting]);
  };

  /** `timeoutMs` overrides the client's default for slow commands such as package installs. */
  const requestDaemon = async (command, payload, { timeoutMs } = {}) => {
    try {
      const { credential } = await ensureReady();
      return await request({ endpoint: paths.endpoint, credential, command, payload, ...(timeoutMs ? { timeoutMs } : {}) });
    } catch (error) {
      throw toUnavailable(error);
    }
  };

  const subscribe = async ({ sessionId, fromSequence, streamEpoch, onEvent, onError, signal }) => {
    if (signal?.aborted) return () => {};
    try {
      const { credential } = await ensureReady();
      return subscribeSessionDaemon({ endpoint: paths.endpoint, credential, sessionId, fromSequence, streamEpoch, onEvent, onError, signal });
    } catch (error) {
      throw toUnavailable(error);
    }
  };

  /**
   * Stop a launcher daemon this server has a record for. The record, which a
   * claim rewrites, says who owns it. The daemon is asked first, but its state
   * file and answers come from inside the sandbox, so a missing, forged or
   * refused answer cannot keep the server from stopping what it started.
   */
  const stopRecordedLauncher = async (record) => {
    if (record.serverInstanceId !== paths.serverInstanceId) throw new PiSessionDaemonUnavailableError('DAEMON_OWNERSHIP_MISMATCH');
    let state;
    try {
      const credential = await readCredential();
      ({ state } = await probe(credential));
      await askToShutDown(state, credential);
    } catch (error) {
      allowUnavailable(error);
    }
    await finishLauncherStop(state ?? await readState());
  };

  const stopDaemon = async () => {
    const record = await launcher.read();
    if (record) {
      await stopRecordedLauncher(record);
      return;
    }
    const credential = await readCredential().catch(allowUnavailable);
    const recorded = credential && await readState();
    if (!recorded) return;
    if (recorded.state === 'failed') {
      if (!await isStateDaemonRunning(recorded)) await removeStaleState(recorded);
      return;
    }
    const { state } = await probe(credential);
    // For example a development server that stops after the installed server
    // claimed the profile's daemon.
    if (state.serverInstanceId !== paths.serverInstanceId) throw new PiSessionDaemonUnavailableError('DAEMON_OWNERSHIP_MISMATCH');
    await shutDown(state, credential);
  };

  const stop = async () => {
    intentionallyStopped = true;
    clearOfflineReplace();
    await startPromise?.catch(() => {});
    await offlineReplaceInFlight?.catch(() => {});
    await withOperationLock(stopDaemon);
    return { state: 'stopped' };
  };

  /** Read-only liveness check: never starts a daemon or changes state. */
  const isRunning = async () => {
    const state = await readState();
    return isOwnRecord(state) && state.state !== 'failed' && await isStateDaemonRunning(state);
  };

  return { paths, start, health, isRunning, request: requestDaemon, subscribe, stop };
};

/**
 * Supervise a project's sandbox daemon: the same daemon command, started
 * through a sandbox launcher. The profile key carries the launch identity,
 * so a changed launcher version, policy, grant set or network never reuses
 * an older daemon. Fails closed with SANDBOX_UNAVAILABLE and the launcher's
 * reason code when the launcher cannot sandbox on this host.
 */
export const createSandboxedPiSessionDaemonSupervisor = async ({
  launcher,
  sandbox,
  env = process.env,
  port,
  runtime,
  version,
  offline = false,
  ...options
}) => {
  const probe = await launcher.probe();
  if (!probe.available) throw Object.assign(new PiSessionDaemonUnavailableError('SANDBOX_UNAVAILABLE'), { reason: probe.code });
  const { grants, network } = sandbox;
  const identity = launcher.identity({ grants, network });
  const base = resolveServerProfile({ env, port, runtime, version });
  const profileKey = `${base.profileKey}-sbx-${sandbox.projectKey}-${identity}`;
  const offlineMode = offline === true || isEnvFlagEnabled(env?.PICHAMBER_OFFLINE);
  const supervisor = createPiSessionDaemonSupervisor({
    daemonReadyTimeoutMs: SANDBOX_DAEMON_READY_TIMEOUT_MS,
    ...options,
    offline: offlineMode,
    env: { ...sandboxDaemonEnv(env), PICHAMBER_PI_AGENT_DIR: sandbox.agentDir },
    cwd: sandbox.cwd,
    profile: { ...base, profileKey },
    // The full key is about 40 characters. Without XDG_RUNTIME_DIR (macOS)
    // the runtime folder sits under the data folder, where a socket path built
    // from it would pass macOS's 103-byte limit, so it is named by a hash.
    runtimeName: `sbx-${createHash('sha256').update(profileKey).digest('hex').slice(0, 16)}`,
    // The daemon reads Pi config through the shadow folder but keys session
    // leases on the real one, like the main daemon.
    leaseAgentDir: sandbox.leaseAgentDir,
    // Its own lease folder, the only one it is granted.
    leaseScope: sandbox.leaseScope,
    launch: ({ command, args, env: childEnv, cwd, paths }) => launcher.prepare({
      argv: [command, ...args],
      env: childEnv,
      cwd,
      tmpDir: sandbox.tmpDir,
      cacheDir: sandbox.cacheDir,
      network,
      // The daemon's own profile and runtime folders derive from the
      // identity, so they are added here rather than hashed into it.
      grants: [
        ...grants,
        { kind: 'readWrite', path: paths.profileDir },
        { kind: 'readFile', path: paths.credentialFile },
        { kind: 'unixSocketBind', dir: paths.runtimeDir },
      ],
    }),
  });
  return { ...supervisor, sandbox: { launcher: launcher.id, version: probe.version, identity } };
};
