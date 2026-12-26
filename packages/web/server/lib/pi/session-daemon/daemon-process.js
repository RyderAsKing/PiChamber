import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSessionDaemon } from './session-daemon.js';
import { createSandboxedFoldersReader } from '../sandbox/sandboxed-folders.js';
import { ensureOpenUrlBrowser, watchOpenUrlBrowser } from '../../open-url/browser-env.js';
import { SESSION_DAEMON_PROTOCOL_VERSION } from './ipc-protocol.js';
import { sessionEngineFactories } from './engines/index.js';
import { readProcessStart } from '../../server/process-identity.js';
import { onShutdownSignal } from '../../server/shutdown-signals.js';

const DAEMON_ENTRYPOINT = fileURLToPath(import.meta.url);
const isPiOfflineEnv = (value) => typeof value === 'string' && ['1', 'true', 'yes'].includes(value.trim().toLowerCase());
const piOffline = isPiOfflineEnv(process.env.PI_OFFLINE);

const argument = (name) => {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
};

const endpoint = argument('endpoint');
const credentialFile = argument('credential-file');
const stateFile = argument('state-file');
const cwd = argument('cwd');
const agentDir = argument('agent-dir');
const profileKey = argument('profile-key');
const serverInstanceId = argument('server-instance-id');
const serverPid = Number(argument('server-pid'));
const daemonId = argument('daemon-id');
const daemonRuntime = argument('runtime');
const buildId = argument('build-id');
const openUrlSocket = argument('open-url-socket');
const sandboxedFoldersFile = argument('sandboxed-folders-file');
const startedAt = new Date().toISOString();
// Which process this is, beside its pid: the state file outlives the daemon
// (it sits in the data folder, a volume in a container), and a later
// process, even the next daemon, can get the same pid.
const pidStart = (await readProcessStart(process.pid))?.id;

// Pi's built-in MCP extension resolves mcp.json, mcp-auth.json, and mcp.log
// through the SDK's process-wide agent directory rather than the session's.
// This process serves one profile, so point that lookup at the same directory
// the daemon uses for everything else.
if (agentDir) process.env.PI_CODING_AGENT_DIR = agentDir;

const writeState = async (state) => {
  const temporaryPath = `${stateFile}.${process.pid}.tmp`;
  // The mode only counts for a new file, and one left by a dead daemon with
  // this pid may be there.
  await rm(temporaryPath, { force: true });
  await writeFile(temporaryPath, JSON.stringify({
    protocolVersion: SESSION_DAEMON_PROTOCOL_VERSION,
    pid: process.pid,
    ...(pidStart ? { pidStart } : {}),
    endpoint,
    profileKey,
    serverInstanceId,
    serverPid,
    daemonId,
    runtime: daemonRuntime,
    buildId,
    ...state,
  }), { mode: 0o600 });
  await rename(temporaryPath, stateFile);
};

const writeReadyState = (owner) => writeState({ entrypoint: DAEMON_ENTRYPOINT, piOffline, startedAt, ...owner });

const removeOwnState = async () => {
  try {
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    if (state?.pid === process.pid) await rm(stateFile, { force: true });
  } catch {
    // A missing or malformed state sidecar cannot block daemon shutdown.
  }
};

if (!endpoint || !credentialFile || !stateFile || !cwd || !profileKey || !serverInstanceId
  || !Number.isInteger(serverPid) || serverPid <= 0 || !daemonId || !daemonRuntime || !buildId) {
  process.exitCode = 64;
} else {
  let daemon;
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await daemon?.stop();
    } finally {
      await removeOwnState();
    }
  };
  // Before any session starts, so every bash command and extension inherits
  // the PiChamber `$BROWSER` (lib/open-url). Best effort: without it, URLs
  // open the way they did before. The watchdog reinstalls the launcher if its
  // directory is cleaned away while the daemon runs.
  if (openUrlSocket) {
    const openUrlOptions = { socketPath: openUrlSocket, privateDir: dirname(stateFile), tmpdir: os.tmpdir() };
    await ensureOpenUrlBrowser(openUrlOptions);
    watchOpenUrlBrowser(openUrlOptions);
  }
  try {
    const credential = (await readFile(credentialFile, 'utf8')).trim();
    daemon = createSessionDaemon({
      endpoint,
      credential,
      cwd,
      agentDir,
      leaseAgentDir: argument('lease-agent-dir'),
      leaseScope: argument('lease-scope'),
      readOnlyAuth: process.argv.includes('--read-only-auth'),
      engines: sessionEngineFactories,
      profileKey,
      serverInstanceId,
      serverPid,
      daemonId,
      daemonRuntime,
      buildId,
      healthMetadata: { daemonPid: process.pid },
      // Only the main daemon is started with the list of folders that
      // sandbox daemons own; it never starts a runtime in one.
      isSandboxedDirectory: sandboxedFoldersFile && createSandboxedFoldersReader({ file: sandboxedFoldersFile }),
      onOwnershipClaim: writeReadyState,
      onShutdown: () => {
        void stop().finally(() => process.exit(0));
      },
    });
    await daemon.start();
    await writeReadyState();
  } catch (error) {
    // Nothing is logged: errors here can name configuration paths. The parent
    // maps a failed start to a stable error code.
    await daemon?.stop().catch(() => {});
    if (error?.code === 'MALFORMED_SESSION_JSONL' || error?.code === 'SESSION_JSONL_UNREADABLE') {
      await writeState({ state: 'failed', error: { code: error.code } }).catch(() => {});
    } else {
      await removeOwnState();
    }
    process.exitCode = 1;
  }

  onShutdownSignal(() => { void stop().finally(() => process.exit(0)); }, { signals: ['SIGINT', 'SIGTERM', 'SIGHUP'] });
}
