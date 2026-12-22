// Which sessions wait for the user. Two things say so: blocking requests this
// daemon hosts (extension dialogs and surfaces) and summaries other engines
// report. Every device learns it without opening the session.
import { isId } from './ipc-protocol.js';

const KINDS = ['input', 'approval'];
const MAX_COUNT = 99;

const kindOf = (kind) => (KINDS.includes(kind) ? kind : 'input');

/** Read an engine's summary. Null says that nothing waits, undefined that it is unknown or malformed. */
export const normalizePendingInputSummary = (value) => {
  if (value === null || value?.count === 0) return null;
  const { count, kind, since } = value ?? {};
  if (!Number.isSafeInteger(count) || count < 0 || !Number.isFinite(since) || since <= 0) return undefined;
  return { count: Math.min(count, MAX_COUNT), kind: kindOf(kind), since };
};

/** `onHostedSessionSettled(sessionId)` runs once the last request a session hosts closes. */
export const createPendingInputIndex = ({ publish, now = Date.now, onHostedSessionSettled = () => {} }) => {
  // `{ directory, hosted: Map(requestId -> { since, kind }), engine, published }`
  // for each session that waits. Requests are in the order they were opened.
  const sessions = new Map();
  /** What waits for a session's next hosted request, by session. */
  const waiters = new Map();

  const summaryOf = ({ hosted, engine }) => {
    const [oldest] = hosted.values();
    return oldest ? { count: Math.min(hosted.size, MAX_COUNT), kind: oldest.kind, since: oldest.since } : engine;
  };

  /** Publish a changed summary, and drop the session once nothing waits in it. */
  const update = (sessionId, entry) => {
    const pending = summaryOf(entry);
    if (JSON.stringify(pending) !== JSON.stringify(entry.published)) {
      entry.published = pending;
      publish('session.input', { pending, serverNow: now() }, sessionId, entry.directory);
    }
    if (!pending) sessions.delete(sessionId);
  };
  const entryFor = (sessionId, directory) => {
    const entry = sessions.get(sessionId) ?? { hosted: new Map(), engine: null, published: null };
    entry.directory = directory;
    sessions.set(sessionId, entry);
    return entry;
  };
  const hasHostedRequests = (sessionId) => Boolean(sessions.get(sessionId)?.hosted.size);

  return {
    hasHostedRequests,
    summaryFor: (sessionId) => {
      const entry = sessions.get(sessionId);
      return entry ? summaryOf(entry) : null;
    },
    /** `{ sessionId, directory, pending }` of every waiting session, the longest wait first. */
    list: () => [...sessions]
      .map(([sessionId, entry]) => ({ sessionId, directory: entry.directory, pending: summaryOf(entry) }))
      .sort((one, other) => one.pending.since - other.pending.since),

    open({ sessionId, directory, requestId, kind }) {
      if (![sessionId, directory, requestId].every((value) => isId(value))) return;
      const entry = entryFor(sessionId, directory);
      if (entry.hosted.has(requestId)) return;
      entry.hosted.set(requestId, { since: now(), kind: kindOf(kind) });
      update(sessionId, entry);
      for (const wake of waiters.get(sessionId) ?? []) wake();
    },
    close(sessionId, requestId) {
      const entry = sessions.get(sessionId);
      if (!entry?.hosted.delete(requestId)) return;
      update(sessionId, entry);
      if (entry.hosted.size === 0) onHostedSessionSettled(sessionId);
    },
    /** `asked` resolves once the session hosts a request, now or later; `cancel()` when nobody waits any more. */
    nextHostedRequest(sessionId) {
      if (hasHostedRequests(sessionId)) return { asked: Promise.resolve(), cancel: () => {} };
      const waiting = waiters.get(sessionId) ?? new Set();
      waiters.set(sessionId, waiting);
      let wake;
      const asked = new Promise((resolve) => { wake = resolve; });
      waiting.add(wake);
      return {
        asked,
        cancel() {
          waiting.delete(wake);
          if (waiting.size === 0) waiters.delete(sessionId);
        },
      };
    },

    applyEngineSummary(sessionId, directory, summary) {
      if (![sessionId, directory].every((value) => isId(value))) return;
      const entry = entryFor(sessionId, directory);
      entry.engine = summary;
      update(sessionId, entry);
    },

    /** Drop a deleted session without an event: `session.deleted` says it. */
    forgetSession: (sessionId) => { sessions.delete(sessionId); },
    clear() {
      for (const [sessionId, entry] of sessions) {
        entry.hosted.clear();
        entry.engine = null;
        update(sessionId, entry);
      }
    },
  };
};
