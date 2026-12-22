// Which daemon this is and which server owns it. A server claims the daemon
// it finds running after a restart, and only the owner may shut it down.
import { invalidArgument, isId, SessionDaemonProtocolError } from './ipc-protocol.js';

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};

/** `onClaim(owner)` saves a new owner, and `onShutdown()` ends the process. */
export const createDaemonOwnership = ({ profileKey, daemonId, serverInstanceId, serverPid, onClaim, onShutdown }) => {
  let owner = {
    serverInstanceId: isId(serverInstanceId) ? serverInstanceId : undefined,
    serverPid: serverPid > 0 ? serverPid : undefined,
  };

  return {
    get owner() { return owner; },
    /** What session leases record of their holder, or null for a daemon without an identity. */
    get leaseOwner() {
      if (!profileKey || !daemonId || !owner.serverInstanceId) return null;
      return { profileKey, serverInstanceId: owner.serverInstanceId, daemonId, daemonPid: process.pid };
    },
    async claim({ serverInstanceId: id, serverPid: pid }) {
      if (!isId(id) || !Number.isInteger(pid) || pid <= 0) throw invalidArgument('The claiming server instance is invalid.');
      if (owner.serverInstanceId && owner.serverInstanceId !== id && owner.serverPid && isAlive(owner.serverPid)) {
        throw new SessionDaemonProtocolError('OWNERSHIP_CONFLICT', 'The current server still owns this daemon.');
      }
      const next = { serverInstanceId: id, serverPid: pid };
      await onClaim?.(next);
      owner = next;
      return { claimed: true, ...next };
    },
    shutDown({ serverInstanceId: id, daemonId: requestedDaemonId }) {
      if (!isId(id)) throw invalidArgument('The shutting-down server instance is invalid.');
      if ((owner.serverInstanceId && id !== owner.serverInstanceId) || (daemonId && requestedDaemonId !== daemonId)) {
        throw new SessionDaemonProtocolError('OWNERSHIP_MISMATCH', 'The daemon is owned by another server instance.');
      }
      // Once the answer is written.
      if (onShutdown) setImmediate(onShutdown);
      return { shutdown: true };
    },
  };
};
