import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile, spawn as spawnChildProcess } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { resolvePiChamberDataDir } from '../../pichamber-data-dir.js';
import { CrossProcessLockError, readSmallRegularFile, withCrossProcessLock } from '../../server/cross-process-lock.js';
import { isRecordedProcess, parseProcessStat, readProcessStart } from '../../server/process-identity.js';
import { resolveServerProfile } from '../../server/server-profile.js';
import { isLocalSessionDaemonEndpoint, SESSION_DAEMON_PROTOCOL_VERSION as PROTOCOL_VERSION } from './ipc-protocol.js';
import { requestSessionDaemon, SessionDaemonClientError, subscribeSessionDaemon } from './ipc-client.js';

const OPERATION_TIMEOUT_MS = 5_000;
const DAEMON_READY_TIMEOUT_MS = 15_000;
// A sandbox daemon starts the same Node process behind nono's setup and its
// network proxy. On a slow machine two of them starting together took over
// 15 s; the start still fails closed, it only waits longer.
const SANDBOX_DAEMON_READY_TIMEOUT_MS = 45_000;
const RETRY_DELAY_MS = 100;
// sun_path holds 108 bytes on Linux and 104 on macOS, including the
// terminating NUL.
const maxUnixSocketPathBytes = (platform) => (platform === 'darwin' ? 103 : 107);
const DAEMON_ENTRYPOINT = fileURLToPath(new URL('./daemon-process.js', import.meta.url));

class PiSessionDaemonUnavailableError extends Error {
  constructor(code) {
    super('The Pi session daemon is unavailable.');
    this.code = code;
  }
}

// What a caller sees for any failure to reach the daemon.
const toUnavailable = (error) => {
  if (error instanceof PiSessionDaemonUnavailableError) return error;
  return new PiSessionDaemonUnavailableError(
    error instanceof SessionDaemonClientError && error.code !== 'DAEMON_CONNECTION_REFUSED' ? error.code : 'DAEMON_UNAVAILABLE',
  );
};

const isUnreachable = (error) => error instanceof SessionDaemonClientError
  && (error.code === 'DAEMON_CONNECTION_REFUSED' || error.code === 'DAEMON_UNAVAILABLE');

// The result of a start or health check that found the daemon ready.
const readyResult = ({ capabilities, streamEpoch }, extra) => ({
  state: 'ready',
  ...extra,
  protocolVersion: PROTOCOL_VERSION,
  capabilities: capabilities ?? [],
  ...(typeof streamEpoch === 'string' && streamEpoch.length > 0 ? { streamEpoch } : {}),
});

const delay = (milliseconds) => new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));

const rejectAfter = (promise, timeoutMs, code) => new Promise((resolvePromise, rejectPromise) => {
  const timer = setTimeout(() => rejectPromise(new SessionDaemonClientError(code)), timeoutMs);
  // The wrapped request owns its own timeout lifecycle; never hold process
  // shutdown on this outer deadline.
  timer.unref?.();
  promise.then(
    (value) => {
      clearTimeout(timer);
      resolvePromise(value);
    },
    (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    },
  );
});

const getWindowsOwnerKey = () => {
  try {
    return createHash('sha256').update(userInfo().username).digest('hex').slice(0, 16);
  } catch {
    return 'owner';
  }
};

const hasValidStateIdentity = (state) => (
  state
  && state.protocolVersion === PROTOCOL_VERSION
  && Number.isInteger(state.pid)
  && state.pid > 0
  && typeof state.endpoint === 'string'
  && typeof state.profileKey === 'string'
  && state.profileKey.length > 0
);

const isValidState = (state) => hasValidStateIdentity(state) && typeof state.startedAt === 'string';

const isValidFailureState = (state) => hasValidStateIdentity(state)
  && state.state === 'failed'
  && typeof state.error?.code === 'string';

const isPermanentStartupFailure = (code) => code === 'MALFORMED_SESSION_JSONL' || code === 'SESSION_JSONL_UNREADABLE';

// The server's own settings stay out of a sandbox: its UI password, JWT
// secret and tunnel token would let sandboxed code sign in to this server and
// run anything through it, and a shared endpoint override would point the
// sandbox at the main daemon's socket. Only what a daemon reads is kept, so a
// server variable added later is left out unless it is listed here.
const SANDBOX_KEPT_PICHAMBER_ENV = new Set(['PICHAMBER_DATA_DIR', 'PICHAMBER_PI_AGENT_DIR']);
const sandboxDaemonEnv = (env = {}) => Object.fromEntries(
  Object.entries(env).filter(([name]) => (
    !name.toUpperCase().startsWith('PICHAMBER_') || SANDBOX_KEPT_PICHAMBER_ENV.has(name)
  )),
);

const isPidAlive = (processLike, pid) => {
  try {
    processLike.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};

// What identifies a process besides its pid, so a recorded launcher pid that
// was reused by another process is never signaled. Linux: the start time
// (clock ticks since boot) from /proc/<pid>/stat; a zombie counts as gone.
// macOS: `ps` state and start time, which has one-second resolution, so a pid
// reused within the same second is not told apart. Elsewhere (Windows has no
// sandbox launcher) nothing is checked and the answer is null, which signals
// nothing.
const readProcessIdentityFor = (platform) => async (pid) => {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (platform === 'linux') {
    const process = parseProcessStat(await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null));
    return process && process.state !== 'Z' && process.state !== 'X' ? `linux-start:${process.ticks}` : null;
  }
  if (platform === 'darwin') {
    return new Promise((resolveIdentity) => {
      execFile('/bin/ps', ['-o', 'stat=', '-o', 'lstart=', '-p', String(pid)], { timeout: 2_000 }, (error, stdout) => {
        const line = typeof stdout === 'string' ? stdout.trim() : '';
        resolveIdentity(error || !line || line.startsWith('Z')
          ? null
          : `darwin-start:${line.replace(/^\S+\s+/, '').replace(/\s+/g, ' ')}`);
      });
    });
  }
  return null;
};

const chmodIfPossible = async (filePath, mode) => {
  try {
    // A sandbox daemon can write its own profile folder; chmod follows a
    // symlink, so one planted here must not reach the file it points at.
    if ((await lstat(filePath)).isSymbolicLink()) return;
    await chmod(filePath, mode);
  } catch {
    // Windows and some filesystems reject POSIX mode bits; the lock/credential
    // still exists and must remain usable.
  }
};

const makePrivateDir = async (directory) => {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmodIfPossible(directory, 0o700);
};

// Whether the process a pid record names is still running: the pid answers
// and, where the platform can tell, still belongs to the process that wrote
// the record (`process-identity.js`). A container numbers pids from 1 on
// every start, so a record left by the previous container often names a pid
// that a live, unrelated process now has.
const isRecordedPidRunning = async (processLike, readStart, { pid, startId, recordedAt }) => (
  isPidAlive(processLike, pid) && await isRecordedProcess({ pid, startId, recordedAt }, { readStart })
);

const resolvePiSessionDaemonPaths = ({
  env = process.env,
  dataDir = resolvePiChamberDataDir({ env }),
  pathModule = { join, resolve, isAbsolute },
  platform = process.platform,
  profile,
  port,
  runtime,
  version,
  // The runtime folder's name (default: the profile key). Sandbox daemons
  // pass a short one so their socket path fits a Unix socket address.
  runtimeName,
} = {}) => {
  const resolvedProfile = profile && typeof profile.profileKey === 'string'
    ? profile
    : resolveServerProfile({ env, port, runtime, version });
  const {
    profileKey,
    serverInstanceId,
    runtime: profileRuntime,
    source: profileSource,
    development: profileDevelopment,
    buildId,
  } = resolvedProfile;
  const profileDir = pathModule.join(dataDir, 'pi', 'daemons', profileKey);
  const runtimeFolder = runtimeName ?? profileKey;
  const runtimeBaseDir = typeof env.XDG_RUNTIME_DIR === 'string' && env.XDG_RUNTIME_DIR.trim()
    ? pathModule.join(pathModule.resolve(env.XDG_RUNTIME_DIR.trim()), 'pichamber', 'pi-daemons', runtimeFolder)
    : pathModule.join(dataDir, 'runtime', 'pi-daemons', runtimeFolder);
  const configuredEndpoint = typeof env.PICHAMBER_PI_SESSION_DAEMON_ENDPOINT === 'string'
    ? env.PICHAMBER_PI_SESSION_DAEMON_ENDPOINT.trim()
    : '';
  // An explicit endpoint override keeps per-profile sidecars but shares the
  // socket path. A profile never adopts, unlinks, or signals an endpoint it
  // cannot authenticate and identify as its own.
  const endpoint = configuredEndpoint || (platform === 'win32'
    ? `\\\\.\\pipe\\pichamber-pi-session-daemon-${getWindowsOwnerKey()}-${profileKey}`
    : pathModule.join(runtimeBaseDir, 'daemon.sock'));

  if (!isLocalSessionDaemonEndpoint(endpoint, platform)) {
    throw new PiSessionDaemonUnavailableError('INVALID_DAEMON_ENDPOINT');
  }

  const configuredAgentDir = typeof env.PICHAMBER_PI_AGENT_DIR === 'string' ? env.PICHAMBER_PI_AGENT_DIR.trim() : '';
  return {
    endpoint,
    agentDir: configuredAgentDir ? pathModule.resolve(configuredAgentDir) : undefined,
    piDataDir: pathModule.join(dataDir, 'pi'),
    profileDir,
    runtimeDir: runtimeBaseDir,
    credentialFile: pathModule.join(profileDir, 'session-daemon.key'),
    // Open request intake socket (lib/open-url). The server binds it; the
    // daemon points `$BROWSER` children at it. Unused on Windows.
    openUrlSocket: platform === 'win32' ? undefined : pathModule.join(runtimeBaseDir, 'open-url.sock'),
    stateFile: pathModule.join(profileDir, 'daemon-state.json'),
    lockFile: pathModule.join(profileDir, 'operation.lock'),
    logFile: pathModule.join(dataDir, 'logs', `pi-daemon-${profileKey}.log`),
    profileKey,
    serverInstanceId,
    profileRuntime,
    profileSource,
    profileDevelopment: profileDevelopment === true,
    buildId,
  };
};

// Best-effort removal of a dead legacy (pre-profile) daemon record. A live
// legacy daemon is never signaled or adopted; it keeps running until its own
// owner stops it.
const cleanupDeadLegacyDaemonState = async ({ dataDir, processLike, readStart = readProcessStart }) => {
  const stateFile = join(dataDir, 'pi', 'session-daemon-state.json');
  try {
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    if (!Number.isInteger(state?.pid) || state.pid <= 0) return;
    if (await isRecordedPidRunning(processLike, readStart, { pid: state.pid, recordedAt: state.startedAt })) return;
    await rm(stateFile, { force: true });
  } catch {
    // Legacy cleanup must never block profile daemon startup.
  }
};

/**
 * Owns a single daemon for the local PiChamber host. The state sidecar is
 * deliberately non-secret; the credential is read only by this process and
 * the child daemon, never passed to a browser or logged.
 */
export const createPiSessionDaemonSupervisor = ({
  env = process.env,
  cwd = process.cwd(),
  dataDir,
  platform = process.platform,
  processLike = process,
  request = requestSessionDaemon,
  spawn = spawnChildProcess,
  wait = delay,
  startupTimeoutMs = OPERATION_TIMEOUT_MS,
  daemonReadyTimeoutMs = DAEMON_READY_TIMEOUT_MS,
  profile,
  port,
  runtime,
  version,
  launch,
  leaseAgentDir,
  leaseScope,
  runtimeName,
  readProcessIdentity = readProcessIdentityFor(platform),
  readStart = readProcessStart,
  // Runs after every successful health probe, before the request it precedes.
  // `request` talks to that verified daemon directly. Errors are swallowed:
  // the hook must never fail the caller's request.
  onDaemonReady,
} = {}) => {
  const resolvedPaths = resolvePiSessionDaemonPaths({ env, dataDir, platform, profile, port, runtime, version, runtimeName });
  // A daemon started through a launcher runs untrusted code (the agent's
  // shell commands, project extensions) with read-write access to its own
  // profile folder, so its state sidecar, credential and anything else there
  // can be forged. The server keeps what it must trust about that daemon (the
  // launcher it spawned, and the operation lock) in
  // `<dataDir>/pi/launchers/<profileKey>/`. No sandbox grant covers it: the
  // grants are the project, folders under `<dataDir>/pi/sandbox/<key>/`, the
  // session and lease folders under the Pi agent folder,
  // `<dataDir>/worktree/<projectId>`, the profile folder under
  // `<dataDir>/pi/daemons/`, and socket binds in the runtime folder. It sits
  // in the data folder rather than the runtime folder so the record survives
  // a server restart: the detached daemon outlives it and the next server
  // reuses or stops it.
  const launcherDir = launch ? join(resolvedPaths.piDataDir, 'launchers', resolvedPaths.profileKey) : null;
  const paths = launch
    ? {
      ...resolvedPaths,
      lockFile: join(launcherDir, 'operation.lock'),
      launcherFile: join(launcherDir, 'launcher.json'),
      // The server sends the credential to the daemon on every request, so
      // it must be a file the sandbox cannot replace: there the daemon may
      // read it (one read-only file grant) and nothing more.
      credentialFile: join(launcherDir, 'session-daemon.key'),
    }
    : resolvedPaths;
  const serverPid = processLike.pid;
  let startPromise = null;
  let intentionallyStopped = false;
  // True only while this supervisor's first start is in flight and no daemon
  // has answered ready yet. A non-waiting health answers DAEMON_STARTING then;
  // after the first start settles (ready or failed), health waits as before.
  let startAttempted = false;
  let hasBeenReady = false;
  let firstStartInFlight = false;
  let announceFirstStart;
  const firstStartBegan = new Promise((resolve) => { announceFirstStart = resolve; });

  // The daemon a state record names is still running.
  const isStateDaemonRunning = (state) => isRecordedPidRunning(processLike, readStart, {
    pid: state.pid,
    startId: state.pidStart,
    recordedAt: state.startedAt,
  });

  const withOperationLock = async (operation) => {
    // The profile folder for the main daemon; the launcher folder for a
    // launcher daemon.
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
  const readStateFile = async (isValid) => {
    try {
      const state = JSON.parse(await readSmallRegularFile(paths.stateFile));
      return isValid(state) ? state : null;
    } catch {
      return null;
    }
  };
  const readState = () => readStateFile(isValidState);
  const readFailureState = () => readStateFile(isValidFailureState);
  const isOwnRecord = (state) => state?.endpoint === paths.endpoint && state.profileKey === paths.profileKey;

  const readCredential = async () => {
    try {
      const credential = (await readSmallRegularFile(paths.credentialFile)).trim();
      if (credential.length < 32) throw new Error('invalid credential');
      return credential;
    } catch {
      throw new PiSessionDaemonUnavailableError('DAEMON_CREDENTIAL_UNAVAILABLE');
    }
  };

  const ensureCredential = async () => {
    await makePrivateDir(paths.profileDir);
    await makePrivateDir(dirname(paths.credentialFile));
    try {
      const credential = await readCredential();
      await chmodIfPossible(paths.credentialFile, 0o600);
      return credential;
    } catch (error) {
      if (error.code !== 'DAEMON_CREDENTIAL_UNAVAILABLE') throw error;
    }

    const credential = randomBytes(32).toString('hex');
    try {
      await writeFile(paths.credentialFile, `${credential}\n`, { flag: 'wx', mode: 0o600 });
      await chmodIfPossible(paths.credentialFile, 0o600);
      return credential;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw new PiSessionDaemonUnavailableError('DAEMON_CREDENTIAL_UNAVAILABLE');
      return readCredential();
    }
  };

  const ask = (credential, command, payload) => request({
    endpoint: paths.endpoint,
    credential,
    command,
    ...(payload ? { payload } : {}),
    timeoutMs: startupTimeoutMs,
  });

  const probe = async (credential) => {
    const state = await readState();
    if (!isOwnRecord(state)) {
      const failure = await readFailureState();
      throw new PiSessionDaemonUnavailableError(isOwnRecord(failure) ? failure.error.code : 'DAEMON_UNAVAILABLE');
    }
    try {
      const health = await rejectAfter(ask(credential, 'runtime.health'), startupTimeoutMs, 'DAEMON_UNAVAILABLE');
      if (health?.state !== 'ready'
        || health.daemonPid !== state.pid
        || health.profileKey !== paths.profileKey
        || (typeof state.daemonId === 'string' && health.daemonId !== state.daemonId)
        || (typeof state.serverInstanceId === 'string' && health.serverInstanceId !== state.serverInstanceId)
        || (Number.isInteger(state.serverPid) && health.serverPid !== state.serverPid)
        || (typeof state.buildId === 'string' && health.buildId !== state.buildId)) {
        throw new PiSessionDaemonUnavailableError('DAEMON_IDENTITY_MISMATCH');
      }
      return { state, health };
    } catch (error) {
      throw toUnavailable(error);
    }
  };

  // Whether a daemon runs this server's code. A development server also never
  // reuses the daemon of an earlier server instance.
  const isCurrentBuild = ({ state, health }) => state.entrypoint === DAEMON_ENTRYPOINT
    && state.buildId === paths.buildId
    && health.buildId === paths.buildId
    && (!paths.profileDevelopment || state.serverInstanceId === paths.serverInstanceId);

  // What sits at the endpoint's path, or null when nothing does.
  const endpointEntry = async () => {
    if (platform === 'win32') return null;
    try {
      return await lstat(paths.endpoint);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw new PiSessionDaemonUnavailableError('DAEMON_ENDPOINT_UNREADABLE');
    }
  };

  const removeStaleState = async (state) => {
    const current = await readState() ?? await readFailureState();
    if (isOwnRecord(current) && current.pid === state.pid) await rm(paths.stateFile, { force: true });
  };

  const waitForDaemonExit = async (state) => {
    const deadline = Date.now() + startupTimeoutMs;
    while (isPidAlive(processLike, state.pid)) {
      if (Date.now() >= deadline) throw new PiSessionDaemonUnavailableError('DAEMON_STOP_TIMEOUT');
      await wait(RETRY_DELAY_MS);
    }
    await removeStaleState(state);
  };

  // Launcher record: the process this server spawned for a launcher daemon
  // (the launcher itself, `child.pid`), its identity, and the server instance
  // that owns it. It is the only pid a launcher daemon's stop signals.
  const readLauncherRecord = async () => {
    if (!launch) return null;
    try {
      const record = JSON.parse(await readFile(paths.launcherFile, 'utf8'));
      if (!Number.isInteger(record?.pid) || record.pid <= 1
        || typeof record.identity !== 'string' || record.identity.length === 0
        || record.profileKey !== paths.profileKey
        || typeof record.serverInstanceId !== 'string') return null;
      return record;
    } catch {
      return null;
    }
  };

  const writeLauncherRecord = async (record) => {
    await mkdir(launcherDir, { recursive: true, mode: 0o700 });
    const temporary = `${paths.launcherFile}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      await rename(temporary, paths.launcherFile);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  };

  const removeLauncherRecord = async (record) => {
    const current = await readLauncherRecord();
    if (current?.pid === record.pid && current.identity === record.identity) {
      await rm(paths.launcherFile, { force: true });
    }
  };

  const isLauncherAlive = async (record) => (
    Boolean(record) && (await readProcessIdentity(record.pid)) === record.identity
  );

  // Wait for a launcher daemon to stop, signaling only the launcher process
  // this server recorded, after confirming its identity. A launcher daemon's
  // `state.pid` is never signaled: the sandbox can write any pid there.
  // Under `nono run` (0.82.0) the launcher is nono's supervisor process. It
  // forwards SIGTERM to the sandboxed daemon and exits after the daemon does,
  // so waiting on it waits on the daemon. The daemon shares nono's process
  // group (it has no terminal, so nono opens no PTY and makes no new
  // session), so the group is not signaled: the daemon would get SIGTERM
  // twice, and its handler is one-shot, so the second would kill it before
  // its own shutdown finished.
  const finishLauncherDaemonStop = async (state) => {
    const record = await readLauncherRecord();
    if (!record) {
      // No record (a daemon started before records existed, or a lost
      // record): signal nothing and give the authenticated shutdown time to
      // take effect. A forged `state.pid` can only make this wait time out.
      if (state) await waitForDaemonExit(state);
      return;
    }
    if (await isLauncherAlive(record)) {
      try {
        processLike.kill(record.pid, 'SIGTERM');
      } catch {
        if (await isLauncherAlive(record)) throw new PiSessionDaemonUnavailableError('DAEMON_STOP_FAILED');
      }
      const deadline = Date.now() + startupTimeoutMs;
      while (await isLauncherAlive(record)) {
        if (Date.now() >= deadline) throw new PiSessionDaemonUnavailableError('DAEMON_STOP_TIMEOUT');
        await wait(RETRY_DELAY_MS);
      }
    }
    await removeLauncherRecord(record);
    if (state) await removeStaleState(state);
  };

  // Transfer a same-profile daemon to this server instance only after its
  // prior server owner has exited. The daemon persists the new owner before
  // acknowledging the claim, keeping IPC identity and the sidecar in sync.
  const claimDaemonOwnership = async (credential) => {
    try {
      await ask(credential, 'runtime.claim', { serverInstanceId: paths.serverInstanceId, serverPid });
    } catch (error) {
      if (!(error instanceof SessionDaemonClientError)) throw error;
      if (error.code === 'UNKNOWN_COMMAND') return false;
      throw new PiSessionDaemonUnavailableError(error.code === 'OWNERSHIP_CONFLICT' ? 'DAEMON_PROFILE_IN_USE' : error.code);
    }
    return true;
  };

  const recoverVerifiedStaleEndpoint = async (state, credential) => {
    if (!state || await isStateDaemonRunning(state) || !(await endpointEntry())?.isSocket()) return false;

    try {
      await ask(credential, 'runtime.health');
      return false;
    } catch (error) {
      // A dead owner plus an owner-only socket that either refuses or never
      // completes authenticated IPC is a verified stale endpoint. Protocol,
      // authentication, or malformed-response errors remain unverifiable.
      if (!isUnreachable(error)) return false;
    }

    await rm(paths.endpoint, { force: false });
    return true;
  };

  // Authenticated shutdown: prove profile ownership over IPC before
  // signaling anything. A stale server whose daemon was claimed by a newer
  // instance receives an ownership error and must not terminate anything.
  const requestShutdownOverIpc = async (state, credential) => {
    try {
      await ask(credential, 'runtime.shutdown', { serverInstanceId: paths.serverInstanceId, daemonId: state.daemonId });
    } catch (error) {
      if (error instanceof SessionDaemonClientError && !isUnreachable(error) && error.code !== 'UNKNOWN_COMMAND') {
        throw new PiSessionDaemonUnavailableError(error.code === 'OWNERSHIP_MISMATCH' ? 'DAEMON_OWNERSHIP_MISMATCH' : error.code);
      }
      // UNKNOWN_COMMAND (a daemon that predates shutdown) and unreachable
      // daemons fall through to the PID wait below; only a verified owner
      // reaches the signal.
    }
  };

  const requestDaemonShutdown = async (state, credential) => {
    if (state.profileKey !== paths.profileKey) {
      throw new PiSessionDaemonUnavailableError('DAEMON_OWNERSHIP_MISMATCH');
    }
    await requestShutdownOverIpc(state, credential);
    if (launch) {
      await finishLauncherDaemonStop(state);
      return;
    }
    try {
      processLike.kill(state.pid, 'SIGTERM');
    } catch {
      if (isPidAlive(processLike, state.pid)) throw new PiSessionDaemonUnavailableError('DAEMON_STOP_FAILED');
      await removeStaleState(state);
      return;
    }
    await waitForDaemonExit(state);
  };

  const start = async () => {
    intentionallyStopped = false;
    if (startPromise) return startPromise;
    firstStartInFlight = !startAttempted && !hasBeenReady;
    startAttempted = true;
    if (firstStartInFlight) announceFirstStart();
    startPromise = withOperationLock(async () => {
      const credential = await ensureCredential();
      await cleanupDeadLegacyDaemonState({ dataDir: dirname(paths.piDataDir), processLike, readStart });
      try {
        const existing = await probe(credential);
        const claimed = await claimDaemonOwnership(credential);
        if (claimed) {
          // The daemon now answers to this server, so the launcher record,
          // which a launcher daemon's stop checks ownership against, does too.
          const record = await readLauncherRecord();
          if (record && record.serverInstanceId !== paths.serverInstanceId) {
            await writeLauncherRecord({ ...record, serverInstanceId: paths.serverInstanceId });
          }
        }
        if (claimed && isCurrentBuild(existing)) {
          return readyResult((await probe(credential)).health, { reused: true });
        }
        // Replace an older protocol/build, and always replace a development
        // daemon so a source restart cannot keep running stale module code.
        await requestDaemonShutdown(existing.state, credential);
      } catch (error) {
        if (!(error instanceof PiSessionDaemonUnavailableError)) throw error;
        if (error.code === 'DAEMON_STOP_FAILED' || error.code === 'DAEMON_STOP_TIMEOUT'
          || error.code === 'DAEMON_OWNERSHIP_MISMATCH' || error.code === 'DAEMON_PROFILE_IN_USE') throw error;
      }

      const staleState = await readState() ?? await readFailureState();
      if (staleState && await isStateDaemonRunning(staleState)) {
        throw new PiSessionDaemonUnavailableError('DAEMON_UNAVAILABLE');
      }
      // A launcher this server spawned that is still running holds a daemon
      // that does not answer yet; never start a second one beside it, and
      // never lose its record by writing another.
      const previousLauncher = await readLauncherRecord();
      if (previousLauncher) {
        if (await isLauncherAlive(previousLauncher)) throw new PiSessionDaemonUnavailableError('DAEMON_UNAVAILABLE');
        await removeLauncherRecord(previousLauncher);
      }
      if (await endpointEntry()) {
        // Do not unlink a socket we could not authenticate and identify.
        if (!await recoverVerifiedStaleEndpoint(staleState, credential)) throw new PiSessionDaemonUnavailableError('DAEMON_ENDPOINT_UNVERIFIED');
      }
      if (staleState) await removeStaleState(staleState);
      await mkdir(dirname(paths.stateFile), { recursive: true, mode: 0o700 });
      if (platform !== 'win32') {
        await mkdir(paths.runtimeDir, { recursive: true, mode: 0o700 });
        await chmod(paths.runtimeDir, 0o700);
      }
      await makePrivateDir(dirname(paths.logFile));

      const daemonId = randomUUID();
      // A log that cannot be opened only costs the daemon its log.
      let logFd = null;
      try { logFd = openSync(paths.logFile, 'a'); } catch {}
      const closeLog = () => {
        try { if (logFd !== null) closeSync(logFd); } catch {}
      };
      let child;
      let spawnFailed = false;
      let command = processLike.execPath;
      let args = [
        DAEMON_ENTRYPOINT,
        '--endpoint', paths.endpoint,
        '--credential-file', paths.credentialFile,
        '--state-file', paths.stateFile,
        '--cwd', cwd,
        '--profile-key', paths.profileKey,
        '--server-instance-id', paths.serverInstanceId,
        '--server-pid', String(serverPid),
        '--daemon-id', daemonId,
        '--runtime', paths.profileRuntime,
        '--build-id', paths.buildId,
        ...(paths.agentDir ? ['--agent-dir', paths.agentDir] : []),
        ...(leaseAgentDir ? ['--lease-agent-dir', leaseAgentDir] : []),
        ...(leaseScope ? ['--lease-scope', leaseScope] : []),
        ...(paths.openUrlSocket ? ['--open-url-socket', paths.openUrlSocket] : []),
        // A daemon started without a launcher is the main daemon: it must
        // stay out of the folders sandbox daemons own.
        ...(launch ? [] : ['--sandboxed-folders-file', join(paths.piDataDir, 'sandboxed-folders.json')]),
        // A sandbox daemon may only read the real auth.json; Pi's default
        // store locks it beside the real file (read-only-auth.js).
        ...(launch ? ['--read-only-auth'] : []),
      ];
      let childEnv = { ...env, ...(processLike.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
      try {
        // A sandbox launcher wraps the unchanged daemon command. Its stop
        // signals only the launcher process recorded below, never the pid in
        // the state sidecar.
        if (launch) ({ command, args, env: childEnv } = await launch({ command, args, env: childEnv, cwd, paths }));
      } catch (error) {
        closeLog();
        throw new PiSessionDaemonUnavailableError(typeof error?.code === 'string' ? error.code : 'SANDBOX_LAUNCH_FAILED');
      }
      try {
        child = spawn(command, args, {
          cwd,
          detached: platform !== 'win32',
          stdio: logFd === null ? 'ignore' : ['ignore', logFd, logFd],
          windowsHide: true,
          env: childEnv,
        });
      } catch {
        throw new PiSessionDaemonUnavailableError('DAEMON_SPAWN_FAILED');
      } finally {
        closeLog();
      }
      child?.once?.('error', () => { spawnFailed = true; });
      child?.unref?.();
      if (launch && Number.isInteger(child?.pid) && child.pid > 1) {
        // Record the launcher before waiting for readiness, so a daemon that
        // never becomes ready can still be found and stopped. A launcher
        // whose identity cannot be read (already gone, or no way to check on
        // this platform) gets no record, and stop signals nothing.
        const identity = await readProcessIdentity(child.pid);
        if (identity) {
          try {
            await writeLauncherRecord({
              pid: child.pid,
              identity,
              profileKey: paths.profileKey,
              serverInstanceId: paths.serverInstanceId,
              recordedAt: new Date().toISOString(),
            });
          } catch {
            // Without its record the daemon could never be stopped by
            // signal, so it does not get to run.
            try { processLike.kill(child.pid, 'SIGTERM'); } catch { /* already gone */ }
            throw new PiSessionDaemonUnavailableError('DAEMON_LAUNCHER_RECORD_FAILED');
          }
        }
      }

      // Loading Pi settings, providers, and a larger local model catalog can
      // legitimately exceed the short lock/stop operation budget.
      const deadline = Date.now() + daemonReadyTimeoutMs;
      while (Date.now() < deadline) {
        if (spawnFailed) throw new PiSessionDaemonUnavailableError('DAEMON_SPAWN_FAILED');
        try {
          return readyResult((await probe(credential)).health, { reused: false });
        } catch (error) {
          if (spawnFailed) throw new PiSessionDaemonUnavailableError('DAEMON_SPAWN_FAILED');
          if (error instanceof PiSessionDaemonUnavailableError && isPermanentStartupFailure(error.code)) throw error;
          await wait(RETRY_DELAY_MS);
        }
      }
      try {
        if (child?.pid) processLike.kill(child.pid, 'SIGTERM');
      } catch {
        // The child may have exited before the timeout; either way it is not ready.
      }
      throw new PiSessionDaemonUnavailableError('DAEMON_START_TIMEOUT');
    });

    try {
      const started = await startPromise;
      hasBeenReady = true;
      return started;
    } finally {
      startPromise = null;
      firstStartInFlight = false;
    }
  };

  const ensureReady = async () => {
    let credential = await readCredential();
    try {
      const ready = await probe(credential);
      if (isCurrentBuild(ready)) {
        hasBeenReady = true;
        return { credential, ready };
      }
    } catch (probeError) {
      if (intentionallyStopped) throw new PiSessionDaemonUnavailableError('DAEMON_UNAVAILABLE');
      if (probeError instanceof PiSessionDaemonUnavailableError && isPermanentStartupFailure(probeError.code)) {
        throw probeError;
      }
    }
    if (intentionallyStopped) throw new PiSessionDaemonUnavailableError('DAEMON_UNAVAILABLE');
    await start();
    credential = await readCredential();
    return { credential, ready: await probe(credential) };
  };

  const ensureReadyAndNotify = async () => {
    const ready = await ensureReady();
    if (typeof onDaemonReady === 'function') {
      try {
        await onDaemonReady({
          health: ready.ready.health,
          request: (command, payload) => request({ endpoint: paths.endpoint, credential: ready.credential, command, payload }),
        });
      } catch {
        // See onDaemonReady above.
      }
    }
    return ready;
  };

  // `options.timeoutMs` overrides the IPC client's default for slow
  // commands such as package installs.
  const requestDaemon = async (command, payload, options = {}) => {
    try {
      const { credential } = await ensureReadyAndNotify();
      return await request({
        endpoint: paths.endpoint,
        credential,
        command,
        payload,
        ...(Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0 ? { timeoutMs: options.timeoutMs } : {}),
      });
    } catch (error) {
      throw toUnavailable(error);
    }
  };

  const subscribe = async ({ sessionId, fromSequence, streamEpoch, onEvent, onError, signal }) => {
    try {
      if (signal?.aborted) return () => {};
      const { credential } = await ensureReadyAndNotify();
      if (signal?.aborted) return () => {};
      return await subscribeSessionDaemon({ endpoint: paths.endpoint, credential, sessionId, fromSequence, streamEpoch, onEvent, onError, signal });
    } catch (error) {
      throw toUnavailable(error);
    }
  };

  // `waitForStart: false` (the public health route) answers at once with
  // DAEMON_STARTING while the first start is in flight, instead of joining
  // that start: on a slow machine it outlasts the browser's health deadline.
  // The same holds for the probe that begins that start itself; the start
  // then goes on in the background. Every other caller, and every later
  // start, waits as before.
  const health = async ({ waitForStart = true } = {}) => {
    const starting = {
      state: 'unavailable',
      protocolVersion: PROTOCOL_VERSION,
      error: { code: 'DAEMON_STARTING' },
    };
    if (waitForStart) return readHealth();
    if (firstStartInFlight) return starting;
    if (startAttempted) return readHealth();
    return Promise.race([readHealth(), firstStartBegan.then(() => starting)]);
  };

  // Never rejects: a failure is an `unavailable` answer with its code.
  const readHealth = async () => {
    try {
      return readyResult((await ensureReadyAndNotify()).ready.health);
    } catch (error) {
      return {
        state: 'unavailable',
        protocolVersion: PROTOCOL_VERSION,
        error: { code: toUnavailable(error).code },
      };
    }
  };

  // Stop a launcher daemon this server has a record for. Ownership comes from
  // the server-owned record, which a claim rewrites, not from the state
  // sidecar. The authenticated shutdown is still asked for first, but the
  // credential, sidecar and health answer all sit where the sandbox can
  // write, so a missing, forged or refused answer cannot keep the server
  // from stopping the launcher it started.
  const stopRecordedLauncherDaemon = async (record) => {
    if (record.serverInstanceId !== paths.serverInstanceId) {
      throw new PiSessionDaemonUnavailableError('DAEMON_OWNERSHIP_MISMATCH');
    }
    let state = null;
    try {
      const credential = await readCredential();
      ({ state } = await probe(credential));
      await requestShutdownOverIpc(state, credential);
    } catch (error) {
      if (!(error instanceof PiSessionDaemonUnavailableError)) throw error;
    }
    await finishLauncherDaemonStop(state ?? await readState() ?? await readFailureState());
  };

  const stop = async () => {
    intentionallyStopped = true;
    const pendingStart = startPromise;
    if (pendingStart) await pendingStart.catch(() => {});
    return withOperationLock(async () => {
      const launcherRecord = await readLauncherRecord();
      if (launcherRecord) {
        await stopRecordedLauncherDaemon(launcherRecord);
        return { state: 'stopped' };
      }
      let credential;
      try {
        credential = await readCredential();
      } catch (error) {
        if (error?.code !== 'DAEMON_CREDENTIAL_UNAVAILABLE') throw error;
        return { state: 'stopped' };
      }
      const recordedState = await readState();
      if (!recordedState) {
        const failureState = await readFailureState();
        if (failureState && !(await isStateDaemonRunning(failureState))) await removeStaleState(failureState);
        return { state: 'stopped' };
      }
      const { state } = await probe(credential);
      // A stale server must never stop a daemon claimed by a newer instance
      // of the same profile (for example a development server stopping after
      // the installed server claimed the profile daemon).
      if (state.serverInstanceId !== paths.serverInstanceId) {
        throw new PiSessionDaemonUnavailableError('DAEMON_OWNERSHIP_MISMATCH');
      }
      await requestDaemonShutdown(state, credential);
      return { state: 'stopped' };
    });
  };

  /** Read-only liveness check: never starts a daemon or mutates state. */
  const isRunning = async () => {
    const state = await readState();
    return isOwnRecord(state) && await isStateDaemonRunning(state);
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
  ...options
}) => {
  const probe = await launcher.probe();
  if (!probe.available) {
    const error = new PiSessionDaemonUnavailableError('SANDBOX_UNAVAILABLE');
    error.reason = probe.code;
    throw error;
  }
  const identity = launcher.identity({ grants: sandbox.grants, network: sandbox.network });
  const base = resolveServerProfile({ env, port, runtime, version });
  const profile = { ...base, profileKey: `${base.profileKey}-sbx-${sandbox.projectKey}-${identity}` };
  // The full key is about 40 characters. Without XDG_RUNTIME_DIR (macOS) the
  // runtime folder sits under the data folder, where a socket path built
  // from it would pass macOS's 103-byte limit, so it is named by a hash.
  const runtimeName = `sbx-${createHash('sha256').update(profile.profileKey).digest('hex').slice(0, 16)}`;
  const ownEnv = sandboxDaemonEnv(env);
  const supervisor = createPiSessionDaemonSupervisor({
    daemonReadyTimeoutMs: SANDBOX_DAEMON_READY_TIMEOUT_MS,
    ...options,
    env: { ...ownEnv, PICHAMBER_PI_AGENT_DIR: sandbox.agentDir },
    cwd: sandbox.cwd,
    profile,
    runtimeName,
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
      network: sandbox.network,
      // The daemon's own profile and runtime folders derive from the
      // identity, so they are added here rather than hashed into it.
      grants: [
        ...sandbox.grants,
        { kind: 'readWrite', path: paths.profileDir },
        { kind: 'readFile', path: paths.credentialFile },
        { kind: 'unixSocketBind', dir: paths.runtimeDir },
      ],
    }),
  });
  // A long data folder or XDG_RUNTIME_DIR can still push the socket path
  // past the Unix socket address limit, and the daemon's listen would then
  // fail with EINVAL, so refuse it up front with a stable code.
  if (Buffer.byteLength(supervisor.paths.endpoint) > maxUnixSocketPathBytes(options.platform ?? process.platform)) {
    throw new PiSessionDaemonUnavailableError('SANDBOX_ENDPOINT_TOO_LONG');
  }
  return { ...supervisor, sandbox: { launcher: launcher.id, version: probe.version, identity } };
};
