import { readFile, chmod, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSessionDaemon } from './session-daemon.js';
import { createSandboxedFoldersReader } from '../sandbox/sandboxed-folders.js';
import { ensureOpenUrlBrowser, watchOpenUrlBrowser } from '../../open-url/browser-env.js';
import { sessionEngineFactories } from './engines/index.js';
import { readProcessStart } from '../../server/process-identity.js';

const DAEMON_ENTRYPOINT = fileURLToPath(import.meta.url);

const argument = (name) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
};

const endpoint = argument('--endpoint');
const credentialFile = argument('--credential-file');
const stateFile = argument('--state-file');
const cwd = argument('--cwd');
const agentDir = argument('--agent-dir');
const leaseAgentDir = argument('--lease-agent-dir');
const leaseScope = argument('--lease-scope');
const profileKey = argument('--profile-key');
const serverInstanceId = argument('--server-instance-id');
const serverPid = Number(argument('--server-pid'));
const daemonId = argument('--daemon-id');
const daemonRuntime = argument('--runtime');
const buildId = argument('--build-id');
const openUrlSocket = argument('--open-url-socket');
const sandboxedFoldersFile = argument('--sandboxed-folders-file');
const readOnlyAuth = process.argv.includes('--read-only-auth');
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

const exitWithFailure = (code) => {
  // Do not log configuration paths, credentials, or session data from this
  // private process. The parent maps startup failure to a stable error code.
  process.exitCode = code;
};

const chmodIfPossible = async (filePath, mode) => {
  try {
    await chmod(filePath, mode);
  } catch {
    // Windows and some filesystems reject POSIX mode bits; the sidecar must
    // still become the ready/failure record.
  }
};

const writeState = async (state) => {
  const temporaryPath = `${stateFile}.${process.pid}.tmp`;
  await writeFile(temporaryPath, JSON.stringify(state), { mode: 0o600 });
  await chmodIfPossible(temporaryPath, 0o600);
  await rename(temporaryPath, stateFile);
  await chmodIfPossible(stateFile, 0o600);
};

const writeReadyState = ({
  ownerServerInstanceId = serverInstanceId,
  ownerServerPid = serverPid,
} = {}) => writeState({
  protocolVersion: 1,
  pid: process.pid,
  ...(pidStart ? { pidStart } : {}),
  endpoint,
  entrypoint: DAEMON_ENTRYPOINT,
  startedAt,
  profileKey,
  serverInstanceId: ownerServerInstanceId,
  serverPid: ownerServerPid,
  daemonId,
  runtime: daemonRuntime || 'web',
  buildId: buildId || 'unknown',
});

const writeFailureState = (code) => writeState({
  protocolVersion: 1,
  pid: process.pid,
  ...(pidStart ? { pidStart } : {}),
  endpoint,
  state: 'failed',
  error: { code },
  profileKey,
  serverInstanceId,
  serverPid,
  daemonId,
  runtime: daemonRuntime || 'web',
  buildId: buildId || 'unknown',
});

const removeOwnState = async () => {
  try {
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    if (state?.pid === process.pid) await rm(stateFile, { force: true });
  } catch {
    // A missing or malformed state sidecar cannot block daemon shutdown.
  }
};

if (!endpoint || !credentialFile || !stateFile || !cwd || !profileKey || !serverInstanceId
  || !Number.isInteger(serverPid) || serverPid <= 0 || !daemonId) {
  exitWithFailure(64);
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
      ...(agentDir ? { agentDir } : {}),
      ...(leaseAgentDir ? { leaseAgentDir } : {}),
      ...(leaseScope ? { leaseScope } : {}),
      ...(readOnlyAuth ? { readOnlyAuth } : {}),
      engines: sessionEngineFactories,
      profileKey,
      serverInstanceId,
      serverPid,
      daemonId,
      daemonRuntime: daemonRuntime || 'web',
      buildId: buildId || 'unknown',
      healthMetadata: { daemonPid: process.pid },
      // Only the main daemon is started with the list of folders that
      // sandbox daemons own; it never starts a runtime in one.
      ...(sandboxedFoldersFile ? { isSandboxedDirectory: createSandboxedFoldersReader({ file: sandboxedFoldersFile }) } : {}),
      onOwnershipClaim: ({ serverInstanceId: nextServerInstanceId, serverPid: nextServerPid }) => writeReadyState({
        ownerServerInstanceId: nextServerInstanceId,
        ownerServerPid: nextServerPid,
      }),
      onShutdown: () => {
        void stop().finally(() => process.exit(0));
      },
    });
    await daemon.start();
    await writeReadyState();
  } catch (error) {
    try {
      await daemon?.stop();
    } catch {
      // Process exit closes the local listener if startup cleanup also failed.
    }
    if (error?.code === 'MALFORMED_SESSION_JSONL' || error?.code === 'SESSION_JSONL_UNREADABLE') {
      try {
        await writeFailureState(error.code);
      } catch {
        // The supervisor will report the generic startup failure when the sidecar cannot be written.
      }
    } else {
      await removeOwnState();
    }
    exitWithFailure(1);
  }

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => {
      void stop().finally(() => process.exit(0));
    });
  }
}
