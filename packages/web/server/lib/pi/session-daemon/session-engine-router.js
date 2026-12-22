/**
 * Session engine router: daemon-owned dispatch that keeps session-daemon.js
 * to thin call sites. The registry stays in `session-engines.js`; this
 * module owns ownership-first routing, `sessions.create` targeting,
 * listing merges, snapshot framing data, the redacting publish wrapper, and
 * the `engines.list` description.
 *
 * Every function is a cheap guard when no engines are registered (or no
 * registry exists), so the zero-engine path runs exactly the Pi-only code.
 * All engine output is redacted through the injected `redact` dependency
 * (the daemon passes `redactAttachmentValues`).
 */

import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';

import {
  ENGINE_SESSION_COMMANDS,
  ENGINE_UNSUPPORTED_OPERATION,
} from './session-engines.js';
import { normalizePendingInputSummary } from './pending-input.js';

const DETAIL_COMMANDS = new Set([
  'sessions.open',
  'sessions.messages',
  'sessions.navigate',
  'sessions.fork',
  'sessions.clone',
  'sessions.create',
]);

const PROMPT_COMMANDS = new Set(['sessions.prompt', 'sessions.steer', 'sessions.followUp']);

const deliveryOf = (command) => (
  command === 'sessions.steer' ? 'steer' : command === 'sessions.followUp' ? 'followUp' : undefined
);

/**
 * @param {{
 *   getRegistry: () => ({ size: number } | undefined),
 *   resolveDirectory: (requested: unknown) => Promise<string>,
 *   resolveSessionStoreDirectory?: (requested: unknown) => Promise<string>,
 *   sessionInput: (payload: object, delivery?: string, execute?: (payload: object) => Promise<object>) => Promise<object>,
 *   redact: (value: unknown) => unknown,
 *   createError: (code: string, message: string) => Error,
 *   logEngineError?: (engineId: string, event: string, error: unknown) => void,
 *   publish: (event: string, payload: object, sessionId: string, directory?: string) => void,
 *   getStreamEpoch: () => string,
 *   allocateSequence: () => number,
 *   pendingInput?: { applyEngineSummary: (sessionId: string, directory: string, summary: object | null) => void, summaryFor: (sessionId: string) => object | null, forgetSession: (sessionId: string) => void },
 *   getSequence?: () => number,
 * }} deps
 */
export const createSessionEngineRouter = ({
  getRegistry,
  resolveDirectory,
  // Deleting reads the session store, so a removed folder still resolves.
  resolveSessionStoreDirectory = resolveDirectory,
  sessionInput,
  redact,
  createError,
  logEngineError,
  publish,
  getStreamEpoch,
  allocateSequence,
  pendingInput,
  getSequence,
} = {}) => {
  // Redaction is mandatory: engine output never reaches the wire unredacted.
  if (typeof redact !== 'function') throw new TypeError('Session engine output requires a redact function.');
  const applyRedact = redact;
  const fail = (code, message) => {
    throw createError(code, message);
  };

  const hasEngines = () => {
    const registry = getRegistry?.();
    return Boolean(registry) && registry.size > 0;
  };

  const ownerOfSession = (sessionId, directory) => getRegistry?.()?.ownerOfSession?.(sessionId, directory);

  // The input a session waits for. An engine MAY carry it on a snapshot,
  // detail or list row; otherwise the last `session.input` summary from the
  // daemon's index applies.
  const pendingFor = (sessionId, inputState) => {
    const reported = normalizePendingInputSummary(inputState?.pending);
    return reported === undefined ? (pendingInput?.summaryFor(sessionId) ?? null) : reported;
  };

  const publishEngineEvent = (event, payload, sessionId, directory, publishingEngineId) => {
    if (typeof event !== 'string' || event.length === 0 || event === 'session.snapshot') {
      return fail('INVALID_ARGUMENT', 'The session engine event is invalid.');
    }
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return fail('INVALID_ARGUMENT', 'The session engine event session is invalid.');
    }
    if (payload !== undefined && (!payload || typeof payload !== 'object' || Array.isArray(payload))) {
      return fail('INVALID_ARGUMENT', 'The session engine event payload is invalid.');
    }
    if (typeof directory !== 'string' || directory.length === 0 || !isAbsolute(directory)) {
      return fail('INVALID_ARGUMENT', 'The session engine event directory is invalid.');
    }
    // Engines MUST publish `session.input { pending }` on every pending-input
    // transition for live updates. The summary is normalized and folded into
    // the daemon pending-input index, which publishes the canonical event;
    // the engine payload itself is never published directly. Only the engine
    // that owns the session may report its pending input: ownership is
    // checked against the registry so an engine cannot mark a Pi-runtime
    // session (or another engine's session) as needing input.
    if (event === 'session.input') {
      const pending = normalizePendingInputSummary(payload?.pending);
      if (pending === undefined) {
        return fail('INVALID_ARGUMENT', 'The session engine pending input is invalid.');
      }
      let owner;
      try {
        owner = ownerOfSession(sessionId, directory);
      } catch {
        owner = undefined;
      }
      if (!owner || owner.id !== publishingEngineId) {
        return fail('INVALID_ARGUMENT', 'The session engine does not own this session.');
      }
      pendingInput?.applyEngineSummary(sessionId, directory, pending);
      return;
    }
    // `session.deleted` already tells clients; drop pending-input state
    // without publishing a redundant `session.input`.
    if (event === 'session.deleted') {
      pendingInput?.forgetSession(sessionId);
    }
    // Engine notifications are live-only: normalize the level, attach a
    // stable server id and daemon timestamp, and publish through the usual
    // redaction. An invalid notice is a silent no-op (no publish, no throw).
    // Nothing is stored.
    if (event === 'extension.notify') {
      const raw = payload ?? {};
      if (typeof raw.message !== 'string' || raw.message.length === 0) return;
      publish(event, applyRedact({
        id: typeof raw.id === 'string' && raw.id.length > 0
          ? raw.id
          : `notice-${sessionId}-${randomUUID()}`,
        message: raw.message.slice(0, 2000),
        level: raw.level === 'warning' || raw.level === 'error' ? raw.level : 'info',
        createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
      }), sessionId, directory);
      return;
    }
    const { sessionId: _payloadSessionId, directory: _payloadDirectory, ...cleanPayload } = payload ?? {};
    publish(event, applyRedact(cleanPayload), sessionId, directory);
  };

  const snapshotEvent = (sessionId, { resync = false } = {}) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || !hasEngines()) return undefined;
    const owner = ownerOfSession(sessionId);
    if (!owner) return undefined;
    let fields;
    try {
      fields = owner.snapshot(sessionId);
    } catch (error) {
      try {
        logEngineError?.(owner.id, 'snapshot-failed', error);
      } catch {}
      return undefined;
    }
    if (!fields || typeof fields !== 'object' || typeof fields.then === 'function') return undefined;
    const safeFields = applyRedact(fields);
    if (typeof safeFields?.directory !== 'string' || safeFields.directory.length === 0
      || !isAbsolute(safeFields.directory)) return undefined;
    const nextSequence = allocateSequence();
    return {
      sequence: nextSequence,
      payload: {
        isStreaming: false,
        lifecycle: 'idle',
        queue: { steering: 0, followUp: 0 },
        ...safeFields,
        // After the engine's fields, so it cannot inject a malformed value.
        inputState: { pending: pendingFor(sessionId, safeFields.inputState) },
        sessionId,
        directory: safeFields.directory,
        ...(resync ? { resync: true } : {}),
        serverNow: Date.now(),
        lastSequence: nextSequence,
      },
    };
  };

  /** An engine's session detail as the daemon answers it. */
  const stampDetail = (detail, engineId) => {
    if (!detail || typeof detail !== 'object') {
      return fail('MALFORMED_DAEMON_RESPONSE', 'The session engine returned an invalid response.');
    }
    const safe = applyRedact(detail);
    const session = safe.session && typeof safe.session === 'object' ? safe.session : undefined;
    return {
      ...safe,
      inputState: { pending: pendingFor(session?.id, safe.inputState) },
      ...(session ? { session: { ...session, engine: engineId } } : {}),
      streamEpoch: getStreamEpoch(),
    };
  };

  const runHandler = async (engine, command, payload) => {
    const handler = engine.handlers?.[command];
    if (typeof handler !== 'function') {
      return fail(ENGINE_UNSUPPORTED_OPERATION, 'The session engine does not support this command.');
    }
    return handler(payload);
  };

  /** Answer a session command whose session an engine owns; `undefined` leaves it to Pi. */
  const dispatch = async ({ command, payload = {} }) => {
    if (!hasEngines() || (!ENGINE_SESSION_COMMANDS.has(command) && command !== 'extensions.draft')) return undefined;
    if (typeof payload?.sessionId !== 'string' || payload.sessionId.length === 0) return undefined;
    const requestedDir = payload.directory || payload.cwd;
    const owner = ownerOfSession(payload.sessionId, requestedDir);
    if (!owner) return undefined;
    if (command === 'extensions.draft') {
      return fail(ENGINE_UNSUPPORTED_OPERATION, 'The session engine does not support drafts.');
    }
    const resolve = command === 'sessions.delete' ? resolveSessionStoreDirectory : resolveDirectory;
    const enginePayload = requestedDir !== undefined ? { ...payload, directory: await resolve(requestedDir) } : payload;
    if (PROMPT_COMMANDS.has(command)) {
      return sessionInput(enginePayload, deliveryOf(command), async (promptPayload) => {
        const result = await runHandler(owner, command, promptPayload);
        if (!result || typeof result !== 'object' || typeof result.messageId !== 'string' || result.messageId.length === 0) {
          return fail('MALFORMED_DAEMON_RESPONSE', 'The session engine returned an invalid response.');
        }
        return { ...applyRedact(result), accepted: true };
      });
    }
    const result = await runHandler(owner, command, enginePayload);
    return DETAIL_COMMANDS.has(command) ? stampDetail(result, owner.id) : applyRedact(result ?? {});
  };

  const resolveCreateOwner = (createPayload) => {
    const requestedEngine = createPayload && typeof createPayload === 'object' ? createPayload.engine : undefined;
    const registry = getRegistry?.();
    if (requestedEngine !== undefined) {
      if (requestedEngine === 'pi') return undefined;
      const owner = typeof requestedEngine === 'string' ? registry?.get?.(requestedEngine) : undefined;
      if (!owner) return fail('INVALID_ARGUMENT', 'The requested session engine is invalid.');
      if (typeof owner.handlers?.['sessions.create'] !== 'function') {
        return fail(ENGINE_UNSUPPORTED_OPERATION, 'The session engine does not support creation.');
      }
      return owner;
    }
    if (!hasEngines() || !createPayload || typeof createPayload !== 'object'
      || typeof createPayload.model?.providerId !== 'string') {
      return undefined;
    }
    const owner = registry.ownerOfProvider(createPayload.model.providerId);
    if (!owner) return undefined;
    if (typeof owner.handlers?.['sessions.create'] !== 'function') return undefined;
    return owner;
  };

  /** Create a session an engine owns; `undefined` leaves it to Pi. */
  const create = async (payload) => {
    const owner = resolveCreateOwner(payload);
    if (!owner) return undefined;
    // Draft sessions are Pi-native (`sessions.create` with `draft` or
    // `draftSessionId`); an engine knows nothing of them and would create a
    // visible session. Refuse rather than route.
    if (payload.draft === true || payload.draftSessionId !== undefined) {
      return fail(ENGINE_UNSUPPORTED_OPERATION, 'The session engine does not support draft sessions.');
    }
    const created = await runHandler(owner, 'sessions.create', { ...payload, cwd: await resolveDirectory(payload.cwd) });
    return stampDetail(created, owner.id);
  };

  const mergeSessionList = async (piSessions, targetDir) => {
    const registry = getRegistry?.();
    if (!registry || registry.size === 0) return { sessions: piSessions };
    const engineSessions = await registry.listSessions(targetDir);
    // Sampled once when the engine result is merged so every engine row
    // carries the same sequence.
    const observedSequence = typeof getSequence === 'function' ? getSequence() : 0;
    const seenSessionIds = new Set(piSessions.map((item) => item?.session?.id));
    const mergedSessions = [...piSessions];
    const failedSessionEngines = [...engineSessions.failed];
    for (const item of engineSessions.items) {
      if (seenSessionIds.has(item?.session?.id)) {
        if (!failedSessionEngines.includes(item.session.engine)) failedSessionEngines.push(item.session.engine);
        continue;
      }
      seenSessionIds.add(item?.session?.id);
      mergedSessions.push({
        ...item,
        inputState: { pending: pendingFor(item?.session?.id, item?.inputState), sequence: observedSequence },
      });
    }
    return {
      sessions: mergedSessions,
      ...(failedSessionEngines.length > 0 ? { incompleteEngines: failedSessionEngines } : {}),
    };
  };

  const mergeProviders = async (piResult) => {
    const registry = getRegistry?.();
    if (!registry || registry.size === 0) return piResult;
    const engineProviders = await registry.listProviders();
    const seenProviderIds = new Set(piResult.providers.map((provider) => provider.id));
    const mergedProviders = [...piResult.providers];
    const failedProviderEngines = [...engineProviders.failed];
    for (const provider of engineProviders.providers) {
      if (seenProviderIds.has(provider.id)) {
        if (!failedProviderEngines.includes(provider.engine)) failedProviderEngines.push(provider.engine);
        continue;
      }
      seenProviderIds.add(provider.id);
      const { engine: _providerEngine, ...cleanProvider } = provider;
      mergedProviders.push(applyRedact(cleanProvider));
    }
    return {
      providers: mergedProviders,
      ...(failedProviderEngines.length > 0 ? { incompleteEngines: failedProviderEngines } : {}),
    };
  };

  const describe = () => {
    const registry = getRegistry?.();
    if (!registry || registry.size === 0) return { engines: [] };
    return {
      engines: registry.describeEngines().map((entry) => ({
        id: entry.id,
        label: entry.label,
        commands: [...entry.commands],
      })),
    };
  };

  return {
    hasEngines,
    publish: publishEngineEvent,
    snapshotEvent,
    dispatch,
    create,
    resolveCreateOwner,
    mergeSessionList,
    mergeProviders,
    describe,
  };
};
