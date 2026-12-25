/**
 * Routes daemon commands and events between clients and session engines (see
 * session-engines.js): which engine a command or a new session goes to, how
 * engine sessions and providers join Pi's lists, and what an engine may
 * publish. Without engines every function leaves the work to Pi.
 *
 * Everything an engine gives passes through `redact` before a client sees it.
 */

import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';

import { ENGINE_SESSION_COMMANDS, ENGINE_UNSUPPORTED_OPERATION, logSessionEngineError } from './session-engines.js';
import { isId } from './ipc-protocol.js';
import { normalizePendingInputSummary } from './pending-input.js';

const DETAIL_COMMANDS = new Set(['sessions.open', 'sessions.messages', 'sessions.navigate', 'sessions.fork', 'sessions.clone']);
// The send commands, and how each delivers its message.
const DELIVERY = new Map([['sessions.prompt', undefined], ['sessions.steer', 'steer'], ['sessions.followUp', 'followUp']]);
const MAX_NOTICE_CHARS = 2000;

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isDirectory = (value) => typeof value === 'string' && isAbsolute(value);

export const createSessionEngineRouter = ({
  getRegistry,
  resolveDirectory,
  // Deleting reads the session store, so a removed folder still resolves.
  resolveSessionStoreDirectory = resolveDirectory,
  sessionInput,
  redact,
  createError,
  publish,
  getStreamEpoch,
  allocateSequence,
  pendingInput,
  getSequence,
}) => {
  if (typeof redact !== 'function') throw new TypeError('Session engine output requires a redact function.');
  const invalid = (message) => createError('INVALID_ARGUMENT', message);
  const unsupported = (message) => createError(ENGINE_UNSUPPORTED_OPERATION, message);
  const malformedAnswer = () => createError('MALFORMED_DAEMON_RESPONSE', 'The session engine returned an invalid response.');

  const hasEngines = () => getRegistry()?.size > 0;
  const ownerOfSession = (sessionId, directory) => getRegistry()?.ownerOfSession(sessionId, directory);

  // The input a session waits for: what the engine says beside its row,
  // detail or snapshot, or else what it last published.
  const inputStateOf = (sessionId, reported) => {
    const pending = normalizePendingInputSummary(reported?.pending);
    return { pending: pending === undefined ? pendingInput.summaryFor(sessionId) : pending };
  };

  const publishNotice = ({ id, message, level, createdAt }, sessionId, directory) => {
    if (!isId(message)) return;
    publish('extension.notify', redact({
      id: isId(id) ? id : `notice-${sessionId}-${randomUUID()}`,
      message: message.slice(0, MAX_NOTICE_CHARS),
      level: level === 'warning' || level === 'error' ? level : 'info',
      createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
    }), sessionId, directory);
  };

  const publishEngineEvent = (event, payload = {}, sessionId, directory, engineId) => {
    if (!isId(event) || event === 'session.snapshot') throw invalid('The session engine event is invalid.');
    if (!isId(sessionId)) throw invalid('The session engine event session is invalid.');
    if (!isRecord(payload)) throw invalid('The session engine event payload is invalid.');
    if (!isDirectory(directory)) throw invalid('The session engine event directory is invalid.');
    if (event === 'session.input') {
      const pending = normalizePendingInputSummary(payload.pending);
      if (pending === undefined) throw invalid('The session engine pending input is invalid.');
      // An engine cannot mark a session of Pi, or of another engine, as waiting.
      const owner = ownerOfSession(sessionId, directory);
      if (!owner || owner.id !== engineId) throw invalid('The session engine does not own this session.');
      // The index publishes the event itself.
      pendingInput.applyEngineSummary(sessionId, directory, pending);
      return;
    }
    if (event === 'extension.notify') {
      publishNotice(payload, sessionId, directory);
      return;
    }
    // Clients learn that nothing is pending from the deletion itself.
    if (event === 'session.deleted') pendingInput.forgetSession(sessionId);
    const { sessionId: _sessionId, directory: _directory, ...own } = payload;
    publish(event, redact(own), sessionId, directory);
  };

  /** An engine session's state for a client that just connected; `undefined` leaves it to Pi. */
  const snapshotEvent = (sessionId, { resync = false } = {}) => {
    const owner = ownerOfSession(sessionId);
    if (!owner) return undefined;
    let fields;
    try {
      fields = owner.snapshot(sessionId);
    } catch (error) {
      logSessionEngineError(owner.id, 'snapshot-failed', error);
    }
    if (!isRecord(fields) || !isDirectory(fields.directory)) return undefined;
    const sequence = allocateSequence();
    const safe = redact(fields);
    return {
      sequence,
      payload: {
        isStreaming: false,
        lifecycle: 'idle',
        queue: { steering: 0, followUp: 0 },
        ...safe,
        inputState: inputStateOf(sessionId, safe.inputState),
        sessionId,
        ...(resync ? { resync: true } : {}),
        serverNow: Date.now(),
        lastSequence: sequence,
      },
    };
  };

  /** An engine's session detail as the daemon answers it. */
  const stampDetail = (detail, engine) => {
    if (!isRecord(detail)) throw malformedAnswer();
    const { session, inputState, ...safe } = redact(detail);
    return {
      ...safe,
      inputState: inputStateOf(session?.id, inputState),
      ...(session ? { session: { ...session, engine: engine.id } } : {}),
      streamEpoch: getStreamEpoch(),
    };
  };

  const run = async (engine, command, payload) => {
    const handler = engine.handlers[command];
    if (!handler) throw unsupported('The session engine does not support this command.');
    return handler(payload);
  };

  /** Answer a session command whose session an engine owns; `undefined` leaves it to Pi. */
  const dispatch = async ({ command, payload = {} }) => {
    if (!ENGINE_SESSION_COMMANDS.has(command) && command !== 'extensions.draft') return undefined;
    const requested = payload.directory || payload.cwd;
    const owner = ownerOfSession(payload.sessionId, requested);
    if (!owner) return undefined;
    if (command === 'extensions.draft') throw unsupported('The session engine does not support drafts.');
    const resolve = command === 'sessions.delete' ? resolveSessionStoreDirectory : resolveDirectory;
    const enginePayload = requested === undefined ? payload : { ...payload, directory: await resolve(requested) };
    if (DELIVERY.has(command)) {
      return sessionInput(enginePayload, DELIVERY.get(command), async (message) => {
        const result = await run(owner, command, message);
        if (!isId(result?.messageId)) throw malformedAnswer();
        return { ...redact(result), accepted: true };
      });
    }
    const result = await run(owner, command, enginePayload);
    return DETAIL_COMMANDS.has(command) ? stampDetail(result, owner) : redact(result ?? {});
  };

  /** The engine a new session belongs to: the one it names, or else the one that owns its model's provider. */
  const findCreator = ({ engine, model }) => {
    if (engine === 'pi') return undefined;
    if (engine === undefined) {
      const owner = getRegistry()?.ownerOfProvider(model?.providerId);
      return owner?.handlers['sessions.create'] ? owner : undefined;
    }
    const named = getRegistry()?.get(engine);
    if (!named) throw invalid('The requested session engine is invalid.');
    if (!named.handlers['sessions.create']) throw unsupported('The session engine does not support creation.');
    return named;
  };

  /** Create a session an engine owns; `undefined` leaves it to Pi. */
  const create = async (payload) => {
    const owner = findCreator(payload);
    if (!owner) return undefined;
    // Drafts are Pi's own; an engine would create a visible session.
    if (payload.draft === true || payload.draftSessionId !== undefined) {
      throw unsupported('The session engine does not support draft sessions.');
    }
    return stampDetail(await run(owner, 'sessions.create', { ...payload, cwd: await resolveDirectory(payload.cwd) }), owner);
  };

  /** Add engine rows to Pi's. A row whose id is taken marks its engine's list as incomplete, like a failure does. */
  const merge = (piRows, engineRows, failed, { idOf, engineOf, stamp }) => {
    const seen = new Set(piRows.map(idOf));
    const incomplete = new Set(failed);
    const rows = [...piRows];
    for (const row of engineRows) {
      if (seen.has(idOf(row))) incomplete.add(engineOf(row));
      else {
        seen.add(idOf(row));
        rows.push(stamp(row));
      }
    }
    return { rows, ...(incomplete.size > 0 ? { incompleteEngines: [...incomplete] } : {}) };
  };

  const mergeSessionList = async (piSessions, directory) => {
    if (!hasEngines()) return { sessions: piSessions };
    const { items, failed } = await getRegistry().listSessions(directory);
    const sequence = getSequence();
    const { rows, ...incomplete } = merge(piSessions, items, failed, {
      idOf: ({ session }) => session.id,
      engineOf: ({ session }) => session.engine,
      stamp: (row) => ({ ...row, inputState: { ...inputStateOf(row.session.id, row.inputState), sequence } }),
    });
    return { sessions: rows, ...incomplete };
  };

  const mergeProviders = async (piResult) => {
    if (!hasEngines()) return piResult;
    const { providers, failed } = await getRegistry().listProviders();
    const { rows, ...incomplete } = merge(piResult.providers, providers, failed, {
      idOf: ({ id }) => id,
      engineOf: ({ engine }) => engine,
      stamp: ({ engine: _engine, ...provider }) => provider,
    });
    return { providers: rows, ...incomplete };
  };

  return {
    hasEngines,
    publish: publishEngineEvent,
    snapshotEvent,
    dispatch,
    create,
    mergeSessionList,
    mergeProviders,
    describe: () => ({ engines: getRegistry()?.describeEngines() ?? [] }),
  };
};
