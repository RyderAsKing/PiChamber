import { resolve } from 'node:path';

import { SessionDaemonProtocolError, isId } from './ipc-protocol.js';

const keyOf = ({ cwd, sessionId }) => JSON.stringify([cwd, sessionId]);

/**
 * The Pi runtimes in memory, each under the folder and session it runs, with
 * the subscription to its session's events. Pi can replace a runtime's
 * session (new, fork, switch); the runtime then moves to its new identity
 * here.
 */
export function createSessionRuntimeRegistry({ onSessionEvent = () => {}, onSessionReplaced = () => {}, onSessionFollowed = () => {} } = {}) {
  // runtime -> { runtime, cwd, sessionId, session, unsubscribe }
  const records = new Map();
  const recordsByKey = new Map();

  /** The identity a runtime takes with this session, which no other runtime may have. */
  const claimIdentity = ({ runtime }, session) => {
    const { cwd } = runtime;
    const sessionId = session?.sessionId;
    if (!isId(cwd) || !isId(sessionId)) {
      throw new SessionDaemonProtocolError('INVALID_SESSION_RUNTIME', 'The Pi session runtime identity is invalid.');
    }
    const holder = recordsByKey.get(keyOf({ cwd, sessionId }));
    if (holder && holder.runtime !== runtime) {
      throw new SessionDaemonProtocolError('SESSION_RUNTIME_CONFLICT', 'A Pi runtime already owns this session and directory.');
    }
    return { cwd, sessionId };
  };

  const follow = (record, session) => {
    if (typeof session.subscribe !== 'function') {
      throw new SessionDaemonProtocolError('INVALID_SESSION_RUNTIME', 'The Pi session runtime cannot subscribe to session events.');
    }
    record.session = session;
    record.unsubscribe = session.subscribe((event) => onSessionEvent({ cwd: record.cwd, sessionId: record.sessionId }, event));
    onSessionFollowed({ cwd: record.cwd, sessionId: record.sessionId, session });
  };

  const rebind = async (record, session) => {
    const next = claimIdentity(record, session);
    const { cwd, sessionId } = record;
    record.unsubscribe();
    recordsByKey.delete(keyOf(record));
    Object.assign(record, next);
    recordsByKey.set(keyOf(record), record);
    follow(record, session);
    // A reload or tree change may install the same session again.
    if (next.sessionId !== sessionId || next.cwd !== cwd) await onSessionReplaced({ cwd, sessionId }, next);
  };

  const register = (runtime) => {
    if (records.has(runtime)) return;
    const record = { runtime };
    Object.assign(record, claimIdentity(record, runtime.session));
    follow(record, runtime.session);
    records.set(runtime, record);
    recordsByKey.set(keyOf(record), record);
    runtime.setRebindSession((session) => rebind(record, session));
  };

  /** Stop a runtime. One that fails to stop stays here and is still heard. */
  const dispose = async (runtime) => {
    const record = records.get(runtime);
    if (!record) return;
    record.unsubscribe();
    try {
      await runtime.dispose();
    } catch (error) {
      follow(record, record.session);
      throw error;
    }
    runtime.setRebindSession(undefined);
    recordsByKey.delete(keyOf(record));
    records.delete(runtime);
  };

  return {
    get size() { return records.size; },
    get: (identity) => recordsByKey.get(keyOf(identity))?.runtime,
    findBySessionId: (sessionId) => [...records.values()].find((record) => record.sessionId === sessionId)?.runtime,
    listByDirectory: (directory) => [...records.values()].filter(({ cwd }) => resolve(cwd) === resolve(directory)).map(({ runtime }) => runtime),
    listAll: () => [...records.keys()],
    register,
    dispose,
    async disposeAll() {
      const errors = [];
      for (const runtime of [...records.keys()]) await dispose(runtime).catch((error) => { errors.push(error); });
      if (errors.length > 0) throw new AggregateError(errors, 'One or more Pi session runtimes could not be disposed.');
    },
  };
}
