import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { readSmallRegularFile, withCrossProcessLock } from '../../server/cross-process-lock.js';
import { isRecordedProcess, processWideSet, readProcessStart } from '../../server/process-identity.js';
import { SessionDaemonProtocolError } from './ipc-protocol.js';

class SessionLeaseError extends Error {
  constructor(code, message = 'The Pi session lease is unavailable.') {
    super(message);
    this.code = code;
  }
}

/** Whether a pid answers a signal; one owned by another user (EPERM) counts only for `foreign`. */
const pidAnswers = (processLike, pid, { foreign }) => {
  try {
    processLike.kill(pid, 0);
    return true;
  } catch (error) {
    return foreign && error?.code === 'EPERM';
  }
};

// Daemons in this process that have taken a lease. Daemon ids are random
// per daemon, so a lease naming this process's pid with an id not here was
// left by an earlier process that had the same pid.
const leasingDaemonIds = processWideSet('sessionLease.daemonIds');

// The daemon a lease names is still running: its pid answers and
// still belongs to that daemon, not to a later process given the same
// pid. A container restart does that routinely, often to the new daemon
// itself, and a lease left by the old daemon must not lock it out.
const isLeaseHolderRunning = async (lease, { processLike, readStart, foreign }) => {
  if (lease.daemonPid === processLike.pid) return leasingDaemonIds.has(lease.daemonId);
  return pidAnswers(processLike, lease.daemonPid, { foreign })
    && await isRecordedProcess({ pid: lease.daemonPid, startId: lease.daemonStartTime, recordedAt: lease.acquiredAt }, { readStart });
};

const canonicalizeLeaseDir = (value) => {
  const resolved = resolve(String(value ?? ''));
  if (process.platform === 'win32') {
    return resolved.replace(/\\/g, '/').replace(/^([a-z]):/i, (match) => match.toLowerCase());
  }
  return resolved;
};

const leaseHash = ({ agentDir, cwd, sessionId }) => createHash('sha256')
  .update(`${agentDir}\n${cwd}\n${sessionId}`)
  .digest('hex')
  .slice(0, 32);

const LEASE_SCOPE = /^[A-Za-z0-9_-]{1,64}$/;

/** The folder holding every sandbox's own lease folder, one per scope. */
const scopedLeaseRoot = (agentDir) => (
  join(canonicalizeLeaseDir(agentDir), '.pichamber', 'locks', 'sandbox-sessions')
);

/** The lease folder of one scope: all a sandbox daemon is granted. */
export const scopedLeaseDir = (agentDir, scope) => {
  if (typeof scope !== 'string' || !LEASE_SCOPE.test(scope)) throw new SessionLeaseError('INVALID_LEASE_SCOPE');
  return join(scopedLeaseRoot(agentDir), scope);
};

/**
 * Where a session's lease lives. A daemon with a `scope` (a sandbox daemon)
 * keeps its leases in its own folder, the only lease folder it can reach;
 * every other daemon uses the shared one. The file name is the same in
 * both, so a daemon outside a sandbox can look a session up in each scope.
 */
export const resolveSessionLeaseFile = ({ agentDir, cwd, sessionId, scope }) => {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new SessionLeaseError('INVALID_SESSION_ID');
  }
  const canonicalAgentDir = canonicalizeLeaseDir(agentDir);
  const canonicalCwd = canonicalizeLeaseDir(cwd);
  const name = `${leaseHash({ agentDir: canonicalAgentDir, cwd: canonicalCwd, sessionId })}.json`;
  const directory = scope === undefined
    ? join(canonicalAgentDir, '.pichamber', 'locks', 'sessions')
    : scopedLeaseDir(canonicalAgentDir, scope);
  return {
    file: join(directory, name),
    name,
    canonicalAgentDir,
    canonicalCwd,
  };
};

/** The lease stored at `file`, or null when there is none. */
const readLease = async (file) => {
  try {
    return JSON.parse(await readSmallRegularFile(file));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new SessionLeaseError('LEASE_UNREADABLE');
  }
};

const isValidLease = (value) => (
  value
  && typeof value === 'object'
  && typeof value.profileKey === 'string' && value.profileKey.length > 0
  && typeof value.serverInstanceId === 'string' && value.serverInstanceId.length > 0
  && typeof value.daemonId === 'string' && value.daemonId.length > 0
  && Number.isInteger(value.daemonPid) && value.daemonPid > 0
  && typeof value.sessionId === 'string' && value.sessionId.length > 0
);

// The daemon owns resident Pi runtimes. A same-profile server restart may
// claim that daemon and change serverInstanceId without replacing the daemon
// or its runtimes, so the mutable server owner is diagnostic lease metadata,
// not part of lease ownership.
const isOwnLease = (lease, owner) => (
  lease?.profileKey === owner?.profileKey
  && lease?.daemonId === owner?.daemonId
  && lease?.daemonPid === owner?.daemonPid
);

// A live lease a sandbox daemon holds on this session, read from the scope
// folders. Those folders are written by sandboxed code: a file there is read
// as a small regular file or not at all, and only a lease for this very
// session counts.
const scopedLeaseHolder = async ({ canonicalAgentDir, name, sessionId, owner, processLike, readStart }) => {
  const root = scopedLeaseRoot(canonicalAgentDir);
  let scopes;
  try {
    scopes = await readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const scope of scopes) {
    if (!scope.isDirectory() || !LEASE_SCOPE.test(scope.name)) continue;
    let lease;
    try {
      lease = JSON.parse(await readSmallRegularFile(join(root, scope.name, name)));
    } catch {
      continue;
    }
    if (!isValidLease(lease) || lease.sessionId !== sessionId || isOwnLease(lease, owner)) continue;
    // A sandbox daemon runs as this user, so its pid can be signalled. A
    // pid that answers EPERM (pid 1, another user's process) was written by
    // sandboxed code to hold the session forever; it is not a holder.
    if (await isLeaseHolderRunning(lease, { processLike, readStart, foreign: false })) return lease;
  }
  return null;
};

/**
 * Acquire exclusive cross-daemon ownership of one Pi session.
 *
 * Different sessions may run in parallel. The same session may not be
 * resident in two PiChamber daemons. Contention returns
 * `{ acquired: false, owner }` so the daemon can project SESSION_IN_USE
 * instead of pretending the session is absent.
 */
export const acquireSessionLease = async ({
  agentDir,
  cwd,
  sessionId,
  owner,
  processLike = process,
  readStart = readProcessStart,
  timeoutMs = 5_000,
  scope,
}) => {
  if (!owner || typeof owner !== 'object') throw new SessionLeaseError('INVALID_OWNER');
  const { file, name, canonicalAgentDir, canonicalCwd } = resolveSessionLeaseFile({ agentDir, cwd, sessionId, scope });
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  return withCrossProcessLock(`${file}.lock`, async () => {
    const current = await readLease(file);
    if (isValidLease(current) && !isOwnLease(current, owner)) {
      if (await isLeaseHolderRunning(current, { processLike, readStart, foreign: true })) {
        return { acquired: false, owner: current };
      }
    }
    // A sandbox daemon may be running the session. It cannot see this
    // daemon's leases, so the check is made from this side only.
    if (scope === undefined) {
      const holder = await scopedLeaseHolder({ canonicalAgentDir, name, sessionId, owner, processLike, readStart });
      if (holder) return { acquired: false, owner: holder };
    }
    const daemonStartTime = (await readStart(owner.daemonPid))?.id;
    if (owner.daemonPid === processLike.pid) leasingDaemonIds.add(owner.daemonId);
    const lease = {
      profileKey: owner.profileKey,
      serverInstanceId: owner.serverInstanceId,
      daemonId: owner.daemonId,
      daemonPid: owner.daemonPid,
      ...(daemonStartTime ? { daemonStartTime } : {}),
      sessionId,
      cwd: canonicalCwd,
      agentDir: canonicalAgentDir,
      acquiredAt: new Date().toISOString(),
    };
    // Sandbox daemons share this folder, so a name that can be guessed could
    // be planted as a symlink to any file. A random name created with `wx`
    // never writes through one, and the rename replaces whatever sits at the
    // lease path rather than following it.
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(lease), { flag: 'wx', mode: 0o600 });
      await rename(temporary, file);
    } catch {
      await rm(temporary, { force: true }).catch(() => {});
      throw new SessionLeaseError('LEASE_UNREADABLE');
    }
    return { acquired: true, lease };
  }, { timeoutMs, processLike, readStart });
};

export const releaseSessionLease = async ({
  agentDir,
  cwd,
  sessionId,
  owner,
  processLike = process,
  readStart = readProcessStart,
  timeoutMs = 5_000,
  scope,
}) => {
  const { file } = resolveSessionLeaseFile({ agentDir, cwd, sessionId, scope });
  return withCrossProcessLock(`${file}.lock`, async () => {
    const current = await readLease(file);
    if (!current || !isOwnLease(current, owner)) return { released: false };
    await rm(file, { force: true });
    return { released: true };
  }, { timeoutMs, processLike, readStart });
};

/**
 * The leases one daemon holds, as `{ cwd, sessionId }`. `getOwner()` answers
 * null for a daemon without an identity, which then takes no leases. Changes
 * to one session's lease run in order, so retrying a failed release cannot
 * remove a lease that opening the session took in the meantime.
 */
export const createResidentLeases = ({ agentDir, scope, getOwner }) => {
  const queues = new Map();
  // Leases still held for sessions this daemon no longer runs, because
  // releasing them failed. They keep every other daemon out while this one
  // lives, so `sessions.release` retries them.
  const unreleased = new Map();

  const inOrder = (sessionId, work) => {
    const run = (queues.get(sessionId) ?? Promise.resolve()).then(work);
    const tail = run.catch(() => {});
    queues.set(sessionId, tail);
    void tail.then(() => {
      if (queues.get(sessionId) === tail) queues.delete(sessionId);
    });
    return run;
  };

  const release = (lease, { onlyUnreleased = false } = {}) => inOrder(lease.sessionId, async () => {
    const owner = getOwner();
    if (!owner) return { released: false };
    if (onlyUnreleased && !unreleased.has(lease.sessionId)) return { released: false, skipped: true };
    try {
      const result = await releaseSessionLease({ agentDir, scope, owner, ...lease });
      unreleased.delete(lease.sessionId);
      return result;
    } catch {
      unreleased.set(lease.sessionId, lease);
      return { released: false };
    }
  });

  return {
    acquire: (lease) => inOrder(lease.sessionId, async () => {
      const owner = getOwner();
      if (!owner) return;
      const { acquired } = await acquireSessionLease({ agentDir, scope, owner, ...lease }).catch(() => {
        throw new SessionDaemonProtocolError('SESSION_LEASE_UNAVAILABLE', 'The session ownership check is temporarily unavailable.');
      });
      if (!acquired) throw new SessionDaemonProtocolError('SESSION_IN_USE', 'Another PiChamber instance is currently using this session.');
      unreleased.delete(lease.sessionId);
    }),
    /** Never throws: a lease left behind can be taken over once this daemon has exited. */
    release,
    /** Release again what could not be released; `skipped` when the session is open here again. */
    retryRelease: (lease) => release(lease, { onlyUnreleased: true }),
    isUnreleased: (sessionId) => unreleased.has(sessionId),
    listUnreleased: () => [...unreleased.values()],
  };
};
