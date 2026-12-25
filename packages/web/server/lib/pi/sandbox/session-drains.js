import { isAbsolute } from 'node:path';

import { MAIN_DAEMON_KEY, publicDaemonStreamId } from '../session-daemon/daemon-pool.js';

// A send made from the old daemon's epoch right after its session moved is
// accepted by the new daemon for this long (see `sendEpochFor`).
const MOVED_EPOCH_TTL_MS = 2 * 60_000;
const MOVED_LIMIT = 4096;
const FAILURE_LIMIT = 3;
// A draining daemon known to hold a busy session gets longer: a few failed
// polls must not cut a running turn off.
const BUSY_FAILURE_LIMIT = 60;
const ENTRY_LIMIT = 4096;

const isEntryList = (value) => Array.isArray(value) && value.length <= ENTRY_LIMIT && value.every((item) => item
  && typeof item.sessionId === 'string' && item.sessionId.length > 0
  && typeof item.directory === 'string' && isAbsolute(item.directory));

/**
 * Moves (#247). When a project's sessions change daemons, the old daemon
 * drains: it is asked to release the project's folders, idle sessions move at
 * once, and busy ones (mid-turn, compacting, custom surface, pending dialog)
 * stay until their next idle edge. Every move is announced through the pool
 * so clients refetch the session.
 */
export const createSessionDrains = ({ daemonPool, isSessionWithin, pollMs, now, startTimer, stopTimer, log }) => {
  const drains = new Set();
  // sessionId -> { fromEpoch, at } for sessions that just moved.
  const moved = new Map();
  let timer = null;

  /** Tell the pool which daemons still hold sessions of `directories`. */
  const updatePool = (directories) => {
    for (const directory of directories) {
      daemonPool.setDraining(directory, [...drains].filter((drain) => drain.directories.includes(directory)).map((drain) => drain.key));
    }
  };

  const announceMoved = (sessionId, directory, { epoch }) => {
    moved.delete(sessionId);
    if (epoch) moved.set(sessionId, { fromEpoch: epoch, at: now() });
    if (moved.size > MOVED_LIMIT) moved.delete(moved.keys().next().value);
    daemonPool.announceMove(sessionId, directory);
  };

  const finish = async (drain) => {
    if (!drains.delete(drain)) return;
    for (const [sessionId, directory] of drain.pending) announceMoved(sessionId, directory, drain);
    updatePool(drain.directories);
    await drain.onDone?.();
  };

  // The sessions of a draining daemon's answer that are its own to report.
  // The main daemon is trusted. A sandbox daemon may only speak for sessions
  // of the folders it is draining: naming another project's session would
  // route that session's commands into the sandbox. Each is checked once,
  // against where the server finds it.
  const ownSessions = async (drain, items) => {
    const own = new Map();
    for (const { sessionId, directory } of items) {
      if (drain.sandboxed && !drain.verified.has(sessionId)) {
        const isOwn = await isSessionWithin(drain.directories, sessionId, directory);
        drain.verified.set(sessionId, isOwn);
        if (!isOwn) log('Ignored a session a sandbox daemon reported outside its folders');
      }
      if (!drain.sandboxed || drain.verified.get(sessionId)) own.set(sessionId, directory);
    }
    return own;
  };

  // Ask the draining daemon to let go of its folders: idle sessions are
  // disposed now, busy ones at their next idle edge. A session gone from
  // both lists since the last poll was disposed in between.
  const askToRelease = async (drain) => {
    let result;
    try {
      result = await drain.runtime.request('sessions.release', { directories: drain.directories });
      if (!isEntryList(result?.released) || !isEntryList(result.pending)) throw Object.assign(new Error('malformed'), { code: 'DAEMON_PROTOCOL_MISMATCH' });
      drain.failures = 0;
    } catch (error) {
      drain.failures += 1;
      // A daemon that is gone holds nothing; one that keeps failing is
      // given up on (session leases still keep a session in one daemon).
      const limit = drain.pending.size > 0 ? BUSY_FAILURE_LIMIT : FAILURE_LIMIT;
      if (error?.code === 'DAEMON_UNAVAILABLE' || drain.failures >= limit) {
        log('Draining daemon stopped answering', error?.code);
        await finish(drain);
      }
      return;
    }
    if (typeof result.streamEpoch === 'string' && result.streamEpoch.length > 0) drain.epoch = result.streamEpoch;
    const released = await ownSessions(drain, result.released);
    const pending = await ownSessions(drain, result.pending);
    // Finished while it was answering: its project changed back.
    if (!drains.has(drain)) return;
    const before = drain.pending;
    drain.pending = pending;
    for (const [sessionId, directory] of new Map([...before, ...released])) {
      if (!pending.has(sessionId)) announceMoved(sessionId, directory, drain);
    }
    // A session that now waits to switch modes changed state too: clients
    // refetch it and learn it switches after this turn. A daemon
    // replacement is not a switch, so nothing changes for them yet.
    if (drain.isSwitch) {
      for (const [sessionId, directory] of pending) if (!before.has(sessionId)) daemonPool.announceMove(sessionId, directory);
    }
    if (pending.size === 0) await finish(drain);
  };
  /** One question at a time per daemon. */
  const poll = (drain) => {
    drain.polling ??= askToRelease(drain).finally(() => { drain.polling = null; });
    return drain.polling;
  };
  const pollAll = () => Promise.allSettled([...drains].map(poll));

  const drainOf = (sessionId) => [...drains].find((drain) => drain.pending.has(sessionId));

  return {
    /**
     * Start draining `directories` out of the daemon `key`/`runtime`.
     * `isSwitch`: its sessions change mode, rather than only their daemon.
     * `sandboxed`: the old daemon is a sandbox, and `project` the one whose
     * Pi session folders it can write. `onDone` runs once it holds nothing.
     */
    async start({ key, runtime, directories, isSwitch = false, sandboxed = false, project, onDone }) {
      const drain = {
        key, runtime, directories: [...directories], isSwitch, sandboxed, project, onDone,
        pending: new Map(), // sessionId -> folder, still running here
        verified: new Map(), // sessionId -> whether it is this daemon's to report
        epoch: undefined,
        failures: 0,
        polling: null,
      };
      drains.add(drain);
      updatePool(drain.directories);
      if (!timer) {
        timer = startTimer(pollAll, pollMs);
        timer?.unref?.();
      }
      await poll(drain);
    },
    /** Stop waiting for the main daemon's sessions in `directories`: the folders are its own again. */
    async cancelMain(directories) {
      for (const drain of [...drains]) {
        if (drain.key === MAIN_DAEMON_KEY && drain.directories.some((directory) => directories.includes(directory))) await finish(drain);
      }
    },
    hasKey: (key) => [...drains].some((drain) => drain.key === key),
    directoriesOf: (key) => [...drains].filter((drain) => drain.key === key).flatMap((drain) => drain.directories),
    projects: () => [...drains].flatMap(({ project }) => project ?? []),
    /**
     * The daemon still running a session that waits to move: `{ runtime,
     * stream, sandboxed, isSwitch }` (stream undefined for the main daemon), or null.
     */
    holding(sessionId) {
      const drain = drainOf(sessionId);
      if (!drain) return null;
      const { key, runtime, sandboxed, isSwitch } = drain;
      return { runtime, stream: key === MAIN_DAEMON_KEY ? undefined : publicDaemonStreamId(key), sandboxed, isSwitch };
    },
    /**
     * The epoch a send should carry on `runtime`. A client that sends right
     * after its session moved, before it has seen the new daemon's first
     * frame, still holds the old daemon's epoch; for a short while that one
     * epoch is mapped to the new daemon's current epoch. Any other epoch is
     * passed through, so the daemon still refuses stale sends.
     */
    async sendEpochFor(sessionId, epoch, runtime) {
      const record = moved.get(sessionId);
      if (record?.fromEpoch !== epoch) return epoch;
      if (now() - record.at > MOVED_EPOCH_TTL_MS) {
        moved.delete(sessionId);
        return epoch;
      }
      const health = await runtime.request('runtime.health').catch(() => null);
      return typeof health?.streamEpoch === 'string' && health.streamEpoch.length > 0 ? health.streamEpoch : epoch;
    },
    /** Leave every session where it is and stop the daemons that were draining. */
    async stop() {
      if (timer) stopTimer(timer);
      const left = [...drains];
      drains.clear();
      await Promise.allSettled(left.map((drain) => drain.onDone?.()));
    },
  };
};
