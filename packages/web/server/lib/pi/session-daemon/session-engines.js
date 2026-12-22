/**
 * Session engine registry: lets a build add session "engines" (other coding
 * agents) beside the Pi runtime. PiChamber main ships none (engines/index.js),
 * and without one the daemon answers as Pi alone.
 *
 * An engine turns its agent's events into PiChamber's session events and
 * publishes them through its host, so they share the daemon's sequence,
 * stream epoch and replay log. Everything an engine returns or publishes goes
 * through `redact`, so a server-local attachment path it echoes back never
 * reaches a client.
 *
 * Pending input: an engine publishes `session.input { pending }` on every
 * change, for sessions it owns, and may carry `inputState: { pending }` on
 * list rows, snapshots and details. `pending` is `{ count, kind, since }`
 * (`count` 1 to 99, `kind` `'input'` or `'approval'`, `since` epoch ms of the
 * oldest open request), or null when nothing is pending. A missing or
 * malformed value on a row falls back to the last published one; a malformed
 * published one is refused.
 *
 * Notices: `extension.notify { message, level }` is shown live and never
 * stored. The router gives it an id and a time, so clients can tell replays
 * apart and place it where it arrived.
 */

/**
 * The code for a session command an engine has no handler for. The router
 * throws it, so engines never need to.
 */
export const ENGINE_UNSUPPORTED_OPERATION = 'ENGINE_UNSUPPORTED_OPERATION';

const ENGINE_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const MAX_LABEL_LENGTH = 64;
const LIST_TIMEOUT_MS = 10_000;

/** Whether a value can name an engine. `'pi'` is the built-in Pi runtime. */
export const isValidEngineId = (value) => typeof value === 'string' && value !== 'pi' && ENGINE_ID_PATTERN.test(value);

/** Session commands that go to the engine that owns the session. Every other command stays with Pi. */
export const ENGINE_SESSION_COMMANDS = new Set([
  'sessions.open',
  'sessions.messages',
  'sessions.rename',
  'sessions.delete',
  'sessions.tree',
  'sessions.navigate',
  'sessions.fork',
  'sessions.clone',
  'sessions.prompt',
  'sessions.steer',
  'sessions.followUp',
  'sessions.abort',
  'sessions.setModel',
  'sessions.setThinking',
  'sessions.compact',
  'sessions.bash',
  'sessions.abortBash',
]);

/** Commands an engine may handle. `engines.list` answers with these. */
export const ENGINE_HANDLER_COMMANDS = new Set([...ENGINE_SESSION_COMMANDS, 'sessions.create']);

const writeToLog = (engineId, event, code) => {
  process.stderr.write(`[session-engine] ${engineId} ${event} ${code}\n`);
};

/** Log a failure by engine id, event name and stable code only: messages, payloads and paths stay out of the log. */
export const logSessionEngineError = (engineId, event, error, log = writeToLog) => {
  log(engineId, event, ERROR_CODE_PATTERN.test(error?.code) ? error.code : 'UNKNOWN');
};

const engineError = (code, message) => Object.assign(new Error(message), { code });
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isFunction = (value) => typeof value === 'function';

const isValidEngine = (engine) => isRecord(engine)
  && isValidEngineId(engine.id)
  && (engine.label === undefined || (typeof engine.label === 'string' && engine.label.length > 0 && engine.label.length <= MAX_LABEL_LENGTH))
  && (engine.listProviders === undefined || isFunction(engine.listProviders))
  && ['ownsSession', 'ownsProvider', 'listSessions', 'snapshot', 'dispose'].every((method) => isFunction(engine[method]))
  && isRecord(engine.handlers)
  && Object.entries(engine.handlers).every(([command, handler]) => ENGINE_HANDLER_COMMANDS.has(command) && isFunction(handler));

const isValidListRow = (row) => isRecord(row?.session)
  && typeof row.session.id === 'string' && row.session.id.length > 0
  && [row.session.createdAt, row.session.updatedAt, row.updatedAt].every(Number.isFinite);

const isValidProviderRow = (provider) => isRecord(provider)
  && typeof provider.id === 'string'
  && typeof provider.label === 'string'
  && typeof provider.authenticated === 'boolean'
  && Array.isArray(provider.models);

/**
 * @typedef {object} SessionEngineHost
 * @property {(event: string, payload: object | undefined, sessionId: string, directory: string) => void} publish
 *   Engine-facing publish wrapper. `directory` is required and must be an
 *   absolute path; it is passed through as-is and never falls back to Pi's
 *   active project. Engine events share the daemon's global
 *   sequence, stream epoch, and replay log. The wrapper redacts attachment
 *   paths and strips `sessionId` / `directory` keys from the payload so an
 *   engine cannot spoof them. `session.input` summaries are accepted only
 *   from the engine that owns the session (the registry binds the
 *   publishing engine id before routing).
 * @property {(attachments: Array<object> | undefined) => Promise<{ text: string, images: Array<object>, files: Array<object> }>} prepareAttachments
 *   Same attachment preparation Pi prompts use: validates the shape,
 *   reads image bytes as base64 `images`, and turns other files into
 *   `[Attachment <name> is available at <path>]` text lines alongside
 *   path-free `files` metadata (`{ mime, filename }`). The returned `text`
 *   and `images` contain server-local paths and file bytes and must go
 *   only to the native agent, never into published events or results;
 *   router redaction still covers events and results as a backstop.
 *   `files` is path-free metadata safe to publish.
 * @property {string} streamEpoch Opaque stream-lifetime id of the daemon process.
 * @property {string} agentDir Server-side Pi agent directory.
 * @property {string} dataDir PiChamber data root.
 * @property {(engineId: string, event: string, error: unknown) => void} logger
 *   Sanitizing logger: only the engine id, event name, and stable error
 *   code are recorded, never messages or payloads.
 * @property {(code: string, message: string) => Error} createError Builds a
 *   daemon protocol error with the given stable code.
 */

/**
 * @typedef {object} SessionEngine
 * @property {string} id Engine id (`isValidEngineId`; never `'pi'`).
 * @property {string} [label] Optional display label (non-empty, at most 64
 *   characters; defaults to the id).
 * @property {(sessionId: string, directory?: string) => boolean} ownsSession
 *   Sync and cheap, answered from the engine's own index.
 * @property {(providerId: string) => boolean} ownsProvider Sync ownership check.
 * @property {(directory: string, options?: { signal?: AbortSignal }) => Promise<Array<object>>} listSessions
 *   Async rows in Pi's list-row shape. Must THROW on failure so the listing
 *   reports the engine in `failed` instead of empty success. Receives an
 *   AbortSignal aborted when the per-engine timeout fires. Output is
 *   redacted in core before it reaches the wire.
 * @property {((options?: { signal?: AbortSignal }) => Promise<object>) | undefined} [listProviders] Optional
 *   async Pi provider shape (`{ providers: [...] }` or a bare array).
 *   Receives an AbortSignal aborted when the per-engine timeout fires.
 * @property {Record<string, (payload: object) => Promise<object | undefined>>} handlers
 *   Handler map for session-scoped commands. Keys must belong to
 *   `ENGINE_HANDLER_COMMANDS` (the routed session commands plus
 *   `sessions.create`); values must be functions. Detail commands
 *   (open/messages/navigate/fork/clone/create) return a Pi-shaped detail
 *   (`{ session, messages, lastSequence, ... }`); prompt/steer/followUp
 *   return `{ messageId }`; others return a result object or undefined.
 *   A routed command with no handler fails as
 *   `ENGINE_UNSUPPORTED_OPERATION` automatically. Engines own their own
 *   event publication (e.g. `session.deleted` after delete,
 *   `session.updated` after rename). An engine publishing its own live
 *   user start publishes `assistant.message.start` with `role: 'user'` and
 *   includes the `files` metadata from `host.prepareAttachments` as
 *   path-free `file` parts
 *   (`{ type: 'file', id: `${messageId}:file:${index}`, index, mime, filename }`),
 *   the same shape Pi uses, so the browser shows the attachment footer
 *   immediately.
 * @property {(sessionId: string) => object | undefined} snapshot SYNC
 *   snapshot payload fields, or undefined when unavailable (never an empty
 *   session). Must include an absolute `directory`; a snapshot without one
 *   is treated as unavailable. Output is redacted in core.
 * @property {() => Promise<void>} dispose Async teardown.
 */

/**
 * Build the registry from an ordered list of `factory(host)`. Order decides
 * ownership: the first owner wins. A factory that throws is logged and
 * skipped, so the daemon still starts. A malformed engine or a repeated id is
 * a programming error: it throws `INVALID_ENGINE` after disposing the engines
 * made so far.
 */
export const createSessionEngineRegistry = async ({ factories = [], host, logger, listTimeoutMs = LIST_TIMEOUT_MS, redact }) => {
  if (!isFunction(redact)) throw new TypeError('Session engine output requires a redact function.');
  const log = (engineId, event, error) => logSessionEngineError(engineId, event, error, logger);
  const engines = new Map();

  const disposeAll = async () => {
    const errors = [];
    for (const engine of engines.values()) {
      try {
        await engine.dispose();
      } catch (error) {
        log(engine.id, 'dispose-failed', error);
        errors.push(error);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'One or more session engines could not be disposed.');
  };

  for (const factory of factories) {
    let engine;
    try {
      // `publish` carries the engine's own id, so the router can refuse input
      // reported for a session of another engine. Nothing is owned yet while
      // the factory runs.
      engine = await factory({ ...host, publish: (...event) => host.publish(...event, engine?.id) });
    } catch (error) {
      log('unknown', 'factory-failed', error);
      continue;
    }
    if (!isValidEngine(engine) || engines.has(engine.id)) {
      await disposeAll().catch(() => {});
      throw engineError('INVALID_ENGINE', 'The session engine registration is invalid.');
    }
    engines.set(engine.id, engine);
  }

  const ownerOf = (id, owns) => {
    if (typeof id !== 'string' || id.length === 0) return undefined;
    for (const engine of engines.values()) {
      try {
        if (owns(engine)) return engine;
      } catch (error) {
        log(engine.id, 'owns-failed', error);
      }
    }
    return undefined;
  };

  const withTimeout = async (ask) => {
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(engineError('ENGINE_TIMEOUT', 'The session engine listing timed out.'));
      }, listTimeoutMs);
    });
    try {
      return await Promise.race([ask(controller.signal), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };

  /** Ask several engines at once. One that fails, hangs or answers nonsense is named in `failed`, never taken for an empty list. */
  const listFrom = async (asked, ask, isValidRow, stamp) => {
    const answers = await Promise.allSettled(asked.map(async (engine) => {
      const rows = await withTimeout(async (signal) => ask(engine, signal));
      if (!Array.isArray(rows) || !rows.every(isValidRow)) throw engineError('INVALID_ENGINE', 'The session engine returned an invalid listing.');
      return rows;
    }));
    const rows = [];
    const failed = [];
    answers.forEach(({ value, reason }, index) => {
      const { id } = asked[index];
      if (value) rows.push(...value.map((row) => stamp(redact(row), id)));
      else {
        log(id, 'list-failed', reason);
        failed.push(id);
      }
    });
    return { rows, failed };
  };

  // Callers that ask while a listing runs share it.
  const running = new Map();
  const shared = (key, run) => {
    if (!running.has(key)) running.set(key, run().finally(() => running.delete(key)));
    return running.get(key);
  };

  return {
    get size() { return engines.size; },
    get: (id) => engines.get(id),
    ownerOfSession: (sessionId, directory) => ownerOf(sessionId, (engine) => engine.ownsSession(sessionId, directory)),
    ownerOfProvider: (providerId) => ownerOf(providerId, (engine) => engine.ownsProvider(providerId)),
    listSessions: (directory) => shared(`sessions:${directory}`, async () => {
      const { rows, failed } = await listFrom(
        [...engines.values()],
        (engine, signal) => engine.listSessions(directory, { signal }),
        isValidListRow,
        (row, engine) => ({ ...row, session: { ...row.session, directory, engine } }),
      );
      return { items: rows, failed };
    }),
    listProviders: () => shared('providers', async () => {
      const { rows, failed } = await listFrom(
        [...engines.values()].filter((engine) => engine.listProviders),
        async (engine, signal) => {
          const answer = await engine.listProviders({ signal });
          return Array.isArray(answer) ? answer : answer?.providers;
        },
        isValidProviderRow,
        // For merging; the router takes it off again.
        (provider, engine) => ({ ...provider, engine }),
      );
      return { providers: rows, failed };
    }),
    describeEngines: () => [...engines.values()].map(({ id, label = id, handlers }) => ({ id, label, commands: Object.keys(handlers).sort() })),
    disposeAll,
  };
};
