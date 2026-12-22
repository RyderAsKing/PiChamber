import {
  codedError, entryId, flag, index, isOptional, isRecord, listOf, nonEmptyString, oneOf, pickAll, positiveInteger, requireInput, requireShape, string, stringUpTo,
} from '../public-fields.js';
import {
  BASH_COMMAND_MAX_CHARS, mergeOtherDaemonsLiveState, projectNavigation, projectPendingInputList, projectSessionDetail, projectSessionList, projectSessionTree, streamEpochField,
} from '../public-projections.js';
import { MAIN_DAEMON_KEY, publicDaemonStreamId } from '../session-daemon/daemon-pool.js';
import { isValidSendOperationId, isValidStreamEpoch } from '../session-daemon/send-operation-registry.js';
import { isValidEngineId } from '../session-daemon/session-engines.js';
import { bodyOf, directoryFrom, requireDaemon, warn } from './http.js';

// A title is one short small-model round trip. The daemon's own generation
// timeout fires first, so this only has to stay above it.
const TITLE_GENERATION_TIMEOUT_MS = 45 * 1000;

/** Sessions: listing, reading, changing and prompting them. */
export const registerSessionRoutes = (route, {
  daemonPool, sandboxManager, routing, archiveStore, sessionShelfStore, attachmentStore, onSessionDeleted,
}) => {
  const { daemonFor, routeDirectoryFor, daemonForClientDirectory, sessionDaemonDirectory, sessionDaemon, sendEpochFor, requestSession } = routing;

  // Sessions run by a sandbox daemon say so, and a session waiting to
  // switch modes after its turn says where to; other rows are unchanged.
  const withSandbox = (item) => {
    if (!sandboxManager) return item;
    const state = sandboxManager.sessionState(item.session.id, item.session.directory);
    return {
      ...item,
      session: { ...item.session, sandboxed: flag(Boolean(state.sandboxed)), pendingSwitch: state.pendingSwitch || undefined },
    };
  };
  const withArchived = (item, archived) => {
    const timeArchived = archived[item.session.id];
    return timeArchived ? { ...item, session: { ...item.session, archived: true, timeArchived } } : item;
  };
  // A stamped response (`streamEpoch`, sequences) from a project daemon says
  // which daemon stream its sequences belong to; main responses are
  // unchanged.
  const withStream = (res, body) => ({ ...body, stream: res.locals.stream || undefined });

  // Tell every device an archive mark changed (a `session.archive` event on
  // the session's stream) so other clients re-list that folder. The change is
  // already saved, so this never delays or fails the request: an older
  // daemon without `archive.publish` only logs, and devices catch up on
  // their next list.
  const publishArchiveChange = (sessionId, archived, directory) => {
    void (async () => daemonFor(directory).request('archive.publish', { sessionId, archived, directory: nonEmptyString(directory) }))()
      .catch(warn('[pi] could not tell other devices about an archive change'));
  };
  // A message or command the user sends ends a snooze and unarchives the
  // session. The send already succeeded, so a failed write only logs.
  const bringBackForActivity = async (sessionId) => {
    try {
      await sessionShelfStore.clearForActivity(sessionId);
    } catch (error) {
      warn('[pi] could not clear the session shelf after a send')(error);
    }
    try {
      if (Object.hasOwn(await archiveStore.read(), sessionId)) {
        await archiveStore.set(sessionId, false);
        publishArchiveChange(sessionId, false);
      }
    } catch (error) {
      warn('[pi] could not unarchive a session after a send')(error);
    }
  };

  route('get', '/sessions', async (req, res) => {
    const { directory } = req.query;
    requireInput(directory === undefined || nonEmptyString(directory));
    // The owner's rows are the list (JSONL is the authority). Other
    // daemons only fill in `live`/`inputState` the owner lacks: daemons
    // still draining this folder after a switch, or, for the all-sessions
    // list, every project daemon (the main daemon lists every folder but
    // only knows its own residents). A failed other daemon leaves those
    // rows unknown.
    // Stamped with the stream of the daemon asked, under the folder's
    // routed spelling, taken before the request.
    const listDirectory = await routeDirectoryFor(directory);
    const others = directory
      ? daemonPool.drainingFor(listDirectory)
      : daemonPool.live().filter((item) => item.key !== MAIN_DAEMON_KEY);
    const owner = daemonFor(listDirectory);
    res.locals.stream = daemonPool.streamFor(listDirectory);
    const [result, ...otherLists] = await Promise.all([
      owner.request('sessions.list', { directory }),
      ...others.map(async ({ key, runtime }) => {
        const list = await runtime.request('sessions.list', { directory }).catch(() => null);
        try {
          return { stream: publicDaemonStreamId(key), streamEpoch: streamEpochField(list?.streamEpoch), items: projectSessionList(list?.sessions) };
        } catch {
          return { items: [] };
        }
      }),
    ]);
    const archived = await archiveStore.read();
    const incompleteEngines = listOf((engine) => (isValidEngineId(engine) ? engine : undefined))(result?.incompleteEngines);
    return withStream(res, {
      streamEpoch: nonEmptyString(result?.streamEpoch),
      incompleteEngines: incompleteEngines?.length > 0 ? incompleteEngines : undefined,
      sessions: mergeOtherDaemonsLiveState(projectSessionList(result?.sessions), otherLists)
        .map((item) => withArchived(withSandbox(item), archived)),
    });
  });

  // Registered before any `/api/pi/sessions/:id` route so `pending-input`
  // is not captured as a session id.
  route('get', '/sessions/pending-input', async () => {
    // Fan out to every live daemon. One failed (or malformed) daemon
    // must not empty the others' lists; the response then says
    // `incomplete` so clients do not treat its absent rows as cleared.
    // Each daemon numbers its own stream: the top-level cursor is the
    // main daemon's (absent when it failed), and a project daemon's
    // entries carry `stream`, with its cursor under `streams[stream]`.
    const daemons = daemonPool.live();
    if (daemons.length === 0) requireDaemon(null);
    const settled = await Promise.allSettled(daemons.map(async ({ runtime }) => (
      projectPendingInputList(await runtime.request('sessions.pendingInput'))
    )));
    const answered = settled.flatMap((item, position) => (item.status === 'fulfilled' ? [{ key: daemons[position].key, ...item.value }] : []));
    if (answered.length === 0) throw settled[0].reason;
    const main = answered.find(({ key }) => key === MAIN_DAEMON_KEY);
    const streams = answered.flatMap(({ key, sequence, streamEpoch }) => (
      key === MAIN_DAEMON_KEY ? [] : [[publicDaemonStreamId(key), { sequence, streamEpoch }]]
    ));
    return {
      sessions: answered.flatMap(({ key, sessions }) => (
        key === MAIN_DAEMON_KEY ? sessions : sessions.map((entry) => ({ ...entry, stream: publicDaemonStreamId(key) }))
      )),
      sequence: main?.sequence,
      streamEpoch: main?.streamEpoch,
      streams: streams.length > 0 ? Object.fromEntries(streams) : undefined,
      incomplete: flag(answered.length < daemons.length),
    };
  });

  /** Titles are written by the folder's owner even while the session's turn finishes elsewhere. */
  const requestTitle = async (req, command, payload, options) => {
    const { sessionId } = req.params;
    const directory = directoryFrom(req);
    return daemonFor(await sessionDaemonDirectory(sessionId, directory)).request(command, { sessionId, directory, ...payload }, options);
  };

  route('patch', '/sessions/:sessionId', async (req) => {
    const title = req.body?.title;
    requireInput(typeof title === 'string');
    await requestTitle(req, 'sessions.rename', { title });
  });

  // Rewrite a session's title from its conversation. The daemon reads the
  // conversation, generates, persists, and publishes `session.updated`; this
  // only routes it and reports the result.
  route('post', '/sessions/:sessionId/generate-title', async (req) => (
    pickAll(await requestTitle(req, 'sessions.generateTitle', {}, { timeoutMs: TITLE_GENERATION_TIMEOUT_MS }), { title: nonEmptyString })
  ));

  const sendSessionDetail = async (req, res) => {
    const detail = withSandbox(projectSessionDetail(await requestSession(req, res, 'sessions.open')));
    return withStream(res, withArchived(detail, await archiveStore.read()));
  };
  route('get', '/sessions/:sessionId', sendSessionDetail);
  route('get', '/sessions/:sessionId/snapshot', sendSessionDetail);

  route('get', '/sessions/:sessionId/messages', async (req, res) => {
    const { before, limit: rawLimit } = req.query;
    const limit = rawLimit === undefined ? undefined : Number(rawLimit);
    requireInput((before === undefined || nonEmptyString(before))
      && (rawLimit === undefined || (typeof rawLimit === 'string' && positiveInteger(limit) && limit <= 100)));
    return withStream(res, projectSessionDetail(await requestSession(req, res, 'sessions.messages', { before, limit })));
  });

  // Stop a draft session's runtime when its draft closes. Only a draft can be
  // discarded; any other session answers `{ discarded: false }` untouched.
  route('post', '/sessions/:sessionId/discard-draft', async (req, res) => {
    const result = await requestSession(req, res, 'sessions.discardDraft');
    return { discarded: result?.discarded === true };
  });

  route('delete', '/sessions/:sessionId', async (req, res) => {
    await requestSession(req, res, 'sessions.delete');
    try {
      await sessionShelfStore.remove(req.params.sessionId);
    } catch (error) {
      warn('[pi] could not remove a deleted session from the shelf')(error);
    }
    try {
      await onSessionDeleted(req.params.sessionId);
    } catch (error) {
      warn('[pi] could not drop a deleted session\'s plugin switches')(error);
    }
  });

  route('get', '/session-shelf', async () => ({ sessions: await sessionShelfStore.read() }));

  // Archive and shelf state are PiChamber metadata, not a Pi session mutation:
  // confirm the session exists without selecting or replacing the daemon's
  // active runtime. Answers the session's own folder.
  const requireListedSession = async (req) => {
    const directory = directoryFrom(req);
    const result = await (await daemonForClientDirectory(directory)).request('sessions.list', { directory });
    const item = projectSessionList(result?.sessions).find(({ session }) => session.id === req.params.sessionId);
    if (!item) throw codedError('INVALID_SESSION');
    return item.session.directory;
  };
  const setArchived = async (sessionId, archived, directory) => {
    await archiveStore.set(sessionId, archived);
    publishArchiveChange(sessionId, archived, directory);
  };

  route('post', '/sessions/:sessionId/shelf', async (req) => {
    const { sessionId } = req.params;
    // Older clients (the Settle release candidate) may still send `settled`:
    // 'settled' archives the session; 'active' and null do nothing. Remove
    // this mapping one release after Archive replaced Settle.
    const { settled, snoozedUntil } = bodyOf(req);
    requireInput((settled !== undefined || snoozedUntil !== undefined)
      && [undefined, null, 'settled', 'active'].includes(settled)
      && (snoozedUntil === undefined || snoozedUntil === null || positiveInteger(snoozedUntil)));
    const directory = await requireListedSession(req);
    if (settled === 'settled') await setArchived(sessionId, true, directory);
    const entry = snoozedUntil === undefined
      ? (await sessionShelfStore.read())[sessionId] ?? null
      : await sessionShelfStore.update(sessionId, { snoozedUntil });
    return { entry };
  });

  route('post', '/sessions/:sessionId/archive', async (req) => {
    const { archived } = bodyOf(req);
    requireInput(typeof archived === 'boolean');
    await setArchived(req.params.sessionId, archived, await requireListedSession(req));
  });

  route('post', '/sessions/:sessionId/editor-draft', async (req, res) => {
    const { text, revision, directory } = bodyOf(req);
    requireInput(string(text)?.length <= 100_000 && index(revision) !== undefined && isOptional('string', directory));
    await requestSession(req, res, 'extensions.draft', { text, revision });
  });

  route('get', '/sessions/:sessionId/tree', async (req, res) => projectSessionTree(await requestSession(req, res, 'sessions.tree')));

  route('post', '/sessions/:sessionId/navigate', async (req, res) => {
    const result = await requestSession(req, res, 'sessions.navigate', { messageId: req.body?.messageId });
    return withStream(res, { ...projectSessionDetail(result), navigation: projectNavigation(result.navigation) });
  });

  for (const [suffix, command] of [['fork', 'sessions.fork'], ['clone', 'sessions.clone']]) {
    route('post', `/sessions/:sessionId/${suffix}`, async (req, res) => {
      const detail = withSandbox(projectSessionDetail(await requestSession(req, res, command, bodyOf(req))));
      res.status(201);
      return withStream(res, detail);
    });
  }

  for (const [suffix, command] of [['prompt', 'sessions.prompt'], ['steer', 'sessions.steer'], ['follow-up', 'sessions.followUp']]) {
    route('post', `/sessions/:sessionId/${suffix}`, async (req, res) => {
      const payload = bodyOf(req);
      requireInput(isValidStreamEpoch(payload.streamEpoch)
        && (payload.operationId === undefined || isValidSendOperationId(payload.operationId))
        && (payload.messageId === undefined || entryId(payload.messageId)));
      const attachmentIds = listOf((attachment) => pickAll(attachment, { id: string }).id)(payload.attachments);
      requireShape(attachmentIds || payload.attachments === undefined);
      const result = await requestSession(req, res, command, {
        ...payload,
        // Resolve happens before the daemon call; consume below is
        // idempotent (retired entries resolve), so a deduplicated replay
        // of an already-consumed attachment still returns the receipt.
        attachments: attachmentIds && await attachmentStore.resolve(attachmentIds),
      });
      requireShape(result?.accepted === true && typeof result.messageId === 'string');
      await attachmentStore.consume?.(attachmentIds ?? []);
      await bringBackForActivity(req.params.sessionId);
      res.status(202);
      return { accepted: true, messageId: result.messageId, deduplicated: flag(result.deduplicated) };
    });
  }

  // Exact read-only receipt lookup for an uncertain send. The client passes
  // the full `kind + sessionId + operationId + streamEpoch` identity; the daemon never
  // invokes Pi and never mutates the registry except bounded expiry
  // eviction. Missing epoch deliberately returns unknown: it cannot identify
  // a daemon lifetime and therefore cannot prove acceptance.
  route('post', '/sessions/:sessionId/send-receipt', async (req, res) => {
    const { sessionId } = req.params;
    const { kind, operationId, streamEpoch } = bodyOf(req);
    requireInput(['prompt', 'steer', 'followUp'].includes(kind) && isValidSendOperationId(operationId)
      && (streamEpoch === undefined || isValidStreamEpoch(streamEpoch)));
    // A session still finishing its turn in a draining daemon has its
    // receipts there.
    const daemon = await sessionDaemon(res, sessionId, 'sessions.sendReceipt', directoryFrom(req));
    const result = await daemon.runtime.request('sessions.sendReceipt', {
      kind,
      sessionId,
      operationId,
      streamEpoch: await sendEpochFor(sessionId, streamEpoch, daemon),
    });
    const { status } = pickAll(result, { status: oneOf('accepted', 'pending', 'expired', 'unknown') });
    return { status, receipt: status === 'accepted' && isRecord(result.receipt) ? result.receipt : undefined };
  });

  for (const [suffix, command] of [['abort', 'sessions.abort'], ['model', 'sessions.setModel'], ['thinking', 'sessions.setThinking']]) {
    route('post', `/sessions/:sessionId/${suffix}`, async (req, res) => {
      await requestSession(req, res, command, bodyOf(req));
    });
  }

  // User shell commands (`!cmd` / `!!cmd`). Acceptance is not completion:
  // output and the recorded result arrive as `session.bash*` events.
  route('post', '/sessions/:sessionId/bash', async (req, res) => {
    const { command, excludeFromContext, clientId } = bodyOf(req);
    requireInput(stringUpTo(BASH_COMMAND_MAX_CHARS)(command)?.trim() && isOptional('boolean', excludeFromContext));
    const result = await requestSession(req, res, 'sessions.bash', {
      command,
      excludeFromContext: flag(excludeFromContext),
      clientId: stringUpTo(128)(clientId),
    });
    requireShape(result?.accepted === true && typeof result.id === 'string');
    await bringBackForActivity(req.params.sessionId);
    res.status(202);
    return { accepted: true, id: result.id };
  });

  route('post', '/sessions/:sessionId/bash/abort', async (req, res) => {
    await requestSession(req, res, 'sessions.abortBash');
  });

  route('post', '/sessions/:sessionId/compact', async (req, res) => {
    const result = await requestSession(req, res, 'sessions.compact', bodyOf(req));
    requireShape(result?.accepted === true);
    res.status(202);
    return { accepted: true };
  });

  route('post', '/sessions', async (req, res) => {
    const input = bodyOf(req);
    const cwd = nonEmptyString(input.cwd) ?? nonEmptyString(input.directory);
    requireInput(cwd);
    const routeCwd = await routeDirectoryFor(cwd);
    res.locals.stream = daemonPool.streamFor(routeCwd);
    // A fresh session is not necessarily empty: extensions may append
    // entries or messages from `session_start`. Project it exactly like a
    // session read so those items, the stream epoch, and extension UI state
    // reach the client instead of failing creation.
    const detail = projectSessionDetail(await daemonFor(routeCwd).request('sessions.create', { ...input, cwd }));
    res.status(201);
    return withStream(res, withSandbox(detail));
  });
};
