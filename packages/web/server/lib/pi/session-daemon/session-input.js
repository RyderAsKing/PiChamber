// What is sent into a session: prompts, steering, follow-ups, clicks on an
// extension's controls and cards, and compaction. A send runs once however
// often it arrives, and is answered when Pi accepts it, not when the turn ends.
import { randomUUID } from 'node:crypto';

import { commandName, normalizeExtensionCommandArgs, parseExtensionCommandName } from '../extension-commands.js';
import { prepareAttachments, redactAttachmentPaths } from './attachments.js';
import { invalidArgument, isId, SessionDaemonProtocolError } from './ipc-protocol.js';
import { createSendOperationRegistry, isValidSendOperationId, isValidStreamEpoch } from './send-operation-registry.js';
import { validateThinking } from './session-model.js';
import { assistantError, modelRefOf } from './session-transcript.js';
import { UserBashError, validateUserBashRequest } from './user-bash.js';

const MAX_PROMPT_BYTES = 64 * 1024;
/** How long a draft's adoption or disposal waits for the commands its controls run. */
const CONTROL_SETTLE_MS = 5_000;

/** Why a send that was seen before, or cannot be tracked, is refused. */
const REFUSALS = {
  stale: ['STALE_STREAM_EPOCH', 'The send belongs to a retired daemon stream epoch.'],
  mismatch: ['OPERATION_PAYLOAD_MISMATCH', 'This operation id was already used with a different payload.'],
  expired: ['OPERATION_EXPIRED', 'This operation id expired after the retention window; retry with a new operation id.'],
  overloaded: ['SESSION_BUSY', 'The daemon is accepting too many sends; retry with backoff.'],
};
const refuse = (reason) => new SessionDaemonProtocolError(...REFUSALS[reason]);

const requirePrompt = ({ sessionId, text, thinking }) => {
  if (typeof sessionId !== 'string' || !isId(text) || Buffer.byteLength(text) > MAX_PROMPT_BYTES) {
    throw new SessionDaemonProtocolError('INVALID_PROMPT', 'The session prompt is invalid.');
  }
  if (thinking !== undefined) validateThinking(thinking);
};

/** What makes a repeated send the same one. */
const fingerprintOf = ({ text, model, thinking, messageId, attachments }) => JSON.stringify([
  text,
  model?.providerId,
  model?.modelId,
  thinking,
  messageId,
  Array.isArray(attachments) ? attachments.map((file) => [file?.id, file?.name, file?.mime, file?.size]) : null,
]);

/** An id a browser made up for its tab, or undefined. */
export const browserId = (value) => (isId(value, 128) ? value : undefined);

const hasExtensionCommand = (session, name) => (session.extensionRunner?.getRegisteredCommands() ?? [])
  .some(({ invocationName }) => invocationName === name);

const isSameModel = (one, other) => one?.providerId === other?.providerId && one?.modelId === other?.modelId;

export const createSessionInput = ({
  residency,
  refresh,
  activity,
  stream,
  extensions,
  model: sessionModel,
  titles,
  userBash,
  sendOperationTtlMs,
}) => {
  const { publish, epoch } = stream;
  const sends = createSendOperationRegistry({ streamEpoch: epoch, ttlMs: sendOperationTtlMs });
  /** Commands running for composer controls, by session. */
  const controlRuns = new Map();

  /**
   * Pi holds new input while an extension command runs without a turn. So does
   * this, since steering would start a second run; clients queue meanwhile.
   */
  const requireNoCommand = (session) => {
    if (activity.commandOnlyRun(session.sessionId, session)) {
      throw new SessionDaemonProtocolError('SESSION_BUSY', 'An extension command is still running.');
    }
  };

  /** The runtime is idle again: what waited for that can happen now. */
  const settleRuntime = (runtime, sessionId) => {
    residency.endInput(runtime);
    void refresh.applyReload(runtime).then(() => residency.idle.touch(sessionId));
    void refresh.applyPending();
  };
  const publishIdle = (sessionId, directory) => {
    activity.publishIdle(sessionId, directory);
    residency.completeShutdown(sessionId);
  };

  /**
   * Hand the prompt to Pi. Resolves when Pi accepts it, with how
   * (`queued`, `handled`, `started`) and the promise of the whole run.
   */
  const promptPi = async (session, text, { command, delivery, images }) => {
    let accept;
    const accepted = new Promise((resolve) => { accept = resolve; });
    // Pi's own rules for typed text apply to a slash command only; other text
    // is sent as it is, as `sendUserMessage()` does.
    const run = (async () => session.prompt(text, {
      ...(text.startsWith('/') ? { source: 'rpc' } : { expandPromptTemplates: false, source: 'extension' }),
      ...(images.length > 0 ? { images } : {}),
      // Also while idle: another send may start a turn before Pi reads this.
      ...(delivery ? { streamingBehavior: delivery } : {}),
      preflightResult: (disposition) => accept(disposition ?? 'started'),
    }))();
    // Pi reports a command handled only once it returns, and one that asks the
    // user something would hold the browser's send until then.
    if (command) accept('handled');
    return { run, disposition: await Promise.race([accepted, run.then(() => 'started')]) };
  };

  const dispatch = async (runtime, payload, delivery, { unavailableCode }) => {
    const { session, cwd } = runtime;
    const { sessionId } = payload;
    await sessionModel.apply(runtime, payload);
    const attachments = await prepareAttachments(payload.attachments);
    const text = [payload.text, attachments.text].filter(Boolean).join('\n\n');
    // Read as Pi does: from the first character to the first space.
    const name = text.startsWith('/') ? text.slice(1).split(' ', 1)[0] : undefined;
    const command = name && hasExtensionCommand(session, name) ? { name } : undefined;
    if (unavailableCode && !command) throw new SessionDaemonProtocolError(unavailableCode, 'The extension command is not available.');
    if (!command && payload.text.trim()) titles.titleFromPrompt(runtime, payload.text);
    // Another client may have started a command during the awaits above. From
    // here to the marker below nothing waits.
    requireNoCommand(session);

    const state = activity.of(sessionId);
    const messageId = isId(payload.messageId) ? payload.messageId : session.sessionManager.getLeafId() ?? `msg_${randomUUID()}`;
    const generation = state.sendGeneration += 1;
    state.userStarts.push({ generation, files: attachments.files, delivery });
    state.inputClientId = browserId(payload.clientId);
    const before = { model: modelRefOf(session.model), thinking: session.thinkingLevel, clientModelChanges: state.clientModelChanges };
    if (command) state.command = command;

    const accepting = promptPi(session, text, { command, delivery, images: attachments.images });
    if (command && activity.commandOnlyRun(sessionId, session)) activity.publishRunning(sessionId, cwd, { command: `/${name}` });
    let accepted;
    try {
      accepted = await accepting;
    } catch (error) {
      const current = activity.of(sessionId);
      if (current.command === command) current.command = undefined;
      activity.removeUserStart(sessionId, generation);
      throw error;
    }
    void followRun(runtime, { ...accepted, sessionId, cwd, command, generation, before });
    return { accepted: true, messageId };
  };

  /** An extension command can switch the model or thinking, which Pi does not tell its subscribers. */
  const publishModelChange = (session, { sessionId, cwd, command, generation, before }) => {
    const state = activity.of(sessionId);
    const model = modelRefOf(session.model);
    if (!model) return;
    const modelChanged = !isSameModel(model, before.model);
    // A command's choice replaces an unsent pick in the composer. Not one a
    // client made while it ran.
    if (command && state.clientModelChanges === before.clientModelChanges && (modelChanged || session.thinkingLevel !== before.thinking)) {
      publish('session.model', { model, source: 'extension' }, sessionId, cwd);
      state.extensionModelSequence = stream.sequence;
    } else if (modelChanged && state.sendGeneration === generation) {
      publish('session.model', { model }, sessionId, cwd);
    }
  };

  /** Follow an accepted send to its end, which can be many minutes away. */
  const followRun = async (runtime, { run, disposition, ...send }) => {
    const { sessionId, cwd, command, generation } = send;
    const { session } = runtime;
    // Read anew each time: a deleted session starts from an empty record.
    const state = () => activity.of(sessionId);
    const isLatest = () => state().sendGeneration === generation;
    const endCommand = () => {
      if (!command || state().command !== command) return;
      state().command = undefined;
      // Only this ends a command's run. A turn it started ends by itself.
      if (!session.isStreaming) publishIdle(sessionId, cwd);
    };
    try {
      await run;
      endCommand();
      // A queued message has yet to start, and its files belong to that start.
      const isQueued = disposition === 'queued' || (disposition !== 'handled' && session.isStreaming);
      if (!isQueued) activity.removeUserStart(sessionId, generation);
      publishModelChange(session, send);
      // Input an extension handled starts no turn, so no turn ends it.
      if (isLatest() && state().settledSendGeneration !== generation && !session.isStreaming) publishIdle(sessionId, cwd);
    } catch (error) {
      endCommand();
      activity.removeUserStart(sessionId, generation);
      if (isLatest()) {
        publish('session.error', error?.message ? assistantError(error.message) : { code: 'ASSISTANT_ERROR' }, sessionId, cwd);
        if (session.isStreaming) void Promise.resolve(session.abort()).catch(() => {});
        else residency.completeShutdown(sessionId);
      }
    } finally {
      settleRuntime(runtime, sessionId);
    }
  };

  /**
   * Run an input in its session. `unavailableCode` is set for a click: the text
   * must be a command the session's extensions have now, or it would reach the
   * model as a prompt.
   */
  const runInput = async (payload, delivery, { unavailableCode } = {}) => {
    const { sessionId } = payload;
    if (!unavailableCode) extensions.resetExtensionDraft(sessionId);
    let runtime = await residency.open(sessionId, payload.directory);
    if (refresh.isPending()) {
      await refresh.applyPending();
      runtime = await residency.open(sessionId, payload.directory);
    }
    await refresh.applyReload(runtime);
    // Steering and follow-ups may arrive as the turn ends, and then start one.
    if (!delivery && runtime.session.isStreaming) {
      throw new SessionDaemonProtocolError('SESSION_BUSY', 'The Pi session already has an active run.');
    }
    requireNoCommand(runtime.session);
    residency.beginInput(runtime);
    try {
      return await dispatch(runtime, payload, delivery, { unavailableCode });
    } catch (error) {
      settleRuntime(runtime, sessionId);
      throw error;
    }
  };

  /**
   * Send a prompt, a `steer` or a `followUp`, once per operation id. The id is
   * claimed before anything happens, and freed when the send fails before Pi
   * accepts it. `execute` is another engine's way to run it
   * (session-engine-router.js).
   */
  const send = async (payload, delivery, execute = runInput) => {
    requirePrompt(payload);
    const { sessionId, operationId, streamEpoch } = payload;
    if (operationId === undefined && streamEpoch === undefined) return execute(payload, delivery);
    if (!isValidStreamEpoch(streamEpoch)) throw invalidArgument('The send stream epoch is invalid.');
    // Sent to a daemon that is gone, which may have run it.
    if (streamEpoch !== epoch) throw refuse('stale');
    if (operationId === undefined) return execute(payload, delivery);
    if (!isValidSendOperationId(operationId)) throw invalidArgument('The send operation id is invalid.');
    const claim = sends.claim({ kind: delivery ?? 'prompt', sessionId, operationId, streamEpoch, fingerprint: fingerprintOf(payload) });
    if (REFUSALS[claim.outcome]) throw refuse(claim.outcome);
    if (claim.outcome === 'accepted') return { ...claim.receipt, deduplicated: true };
    if (claim.outcome === 'pending') return { ...(await claim.settled).receipt, deduplicated: true };
    try {
      const result = await execute(payload, delivery);
      claim.entry.settle({ accepted: true, receipt: { accepted: true, messageId: result.messageId } });
      return result;
    } catch (error) {
      claim.entry.settle({ accepted: false, error });
      throw error;
    }
  };

  /** Run an extension's command for a click, at once, also during a turn. */
  const runClick = ({ session, cwd }, { sessionId, clientId }, text, unavailableCode) => {
    if (!hasExtensionCommand(session, commandName(text))) {
      throw new SessionDaemonProtocolError(unavailableCode, 'The extension command is not available.');
    }
    return runInput({ sessionId, text: `/${text}`, directory: cwd, clientId }, session.isStreaming ? 'steer' : undefined, { unavailableCode });
  };

  return {
    send,
    requireNoCommand,

    /**
     * What became of a send whose answer got lost: `accepted`, `pending`,
     * `expired` (it may have run), or `unknown` (it never ran here).
     */
    findReceipt({ kind, sessionId, operationId, streamEpoch }) {
      if (!['prompt', 'steer', 'followUp'].includes(kind) || !isId(sessionId) || !isValidSendOperationId(operationId)
        || (streamEpoch !== undefined && !isValidStreamEpoch(streamEpoch))) {
        throw invalidArgument('The send receipt lookup is invalid.');
      }
      return sends.query({ kind, sessionId, operationId, streamEpoch: streamEpoch ?? '' });
    },

    /** A click on a composer control. One that is gone, or has the value already, answers `ran: false`. */
    async runControl(payload) {
      const { sessionId, id, value } = payload;
      if (!isId(sessionId, 256) || !isId(id, 64)) throw invalidArgument('The control request is invalid.');
      const { error, command } = extensions.resolveComposerControl(sessionId, id, value);
      if (error && error !== 'CONTROL_NOT_FOUND') throw invalidArgument('The control value is invalid.');
      const runtime = residency.find(sessionId);
      if (error || command === null || !runtime) return { ran: false };
      const run = runClick(runtime, payload, command, 'CONTROL_UNAVAILABLE');
      const runs = controlRuns.get(sessionId) ?? new Set();
      controlRuns.set(sessionId, runs.add(run));
      try {
        await run;
      } finally {
        runs.delete(run);
        if (runs.size === 0) controlRuns.delete(sessionId);
      }
      return { ran: true };
    },

    /** Wait for the commands a session's controls run, for a while: one may be asking the user something. */
    async settleControls(sessionId) {
      const runs = controlRuns.get(sessionId);
      if (!runs) return;
      let timer;
      await Promise.race([
        Promise.allSettled(runs),
        new Promise((resolve) => { timer = setTimeout(resolve, CONTROL_SETTLE_MS); }),
      ]);
      clearTimeout(timer);
    },

    /** A click on a card's action. */
    async runCommand(payload) {
      const { sessionId, command, args } = payload;
      const name = parseExtensionCommandName(command);
      if (!isId(sessionId, 256) || !name || (args !== undefined && typeof args !== 'string')) {
        throw invalidArgument('The command request is invalid.');
      }
      const runtime = residency.find(sessionId) ?? await residency.open(sessionId, payload.directory);
      await runClick(runtime, payload, [name, normalizeExtensionCommandArgs(args)].filter(Boolean).join(' '), 'COMMAND_UNAVAILABLE');
      return { ran: true };
    },

    /** Run a user's `!command`. Its extensions' surfaces use the sending tab's size, like a prompt's. */
    async runBash(payload, directory) {
      const reported = (run) => {
        try {
          return run();
        } catch (error) {
          throw error instanceof UserBashError ? new SessionDaemonProtocolError(error.code, error.message) : error;
        }
      };
      const request = reported(() => validateUserBashRequest(payload));
      const { sessionId } = payload;
      const { session, cwd } = await residency.open(sessionId, directory);
      requireNoCommand(session);
      activity.of(sessionId).inputClientId = browserId(payload.clientId);
      const { id } = reported(() => userBash.start({ sessionId, directory: cwd, session, ...request }));
      return { accepted: true, id };
    },

    async abort({ sessionId }, directory) {
      const { session, cwd } = await residency.open(sessionId, directory);
      const { isStreaming } = session;
      await session.abort();
      if (isStreaming) publish('session.interrupted', { reason: 'user-abort', streaming: true }, sessionId, cwd);
    },

    async compact({ sessionId, model, thinking, customInstructions }, directory) {
      if (thinking !== undefined) validateThinking(thinking);
      if (customInstructions !== undefined && (typeof customInstructions !== 'string' || customInstructions.length > 20_000)) {
        throw invalidArgument('Compaction instructions must be a string no longer than 20,000 characters.');
      }
      const runtime = await residency.open(sessionId, directory);
      const { session, cwd } = runtime;
      if (session.isCompacting || activity.isCompacting(sessionId)) {
        throw new SessionDaemonProtocolError('SESSION_BUSY', 'This session is already compacting.');
      }
      requireNoCommand(session);
      const earlier = activity.of(sessionId).compaction;
      if (model !== undefined) await sessionModel.setModel(runtime, model);
      if (thinking !== undefined) sessionModel.setThinking(runtime, thinking);
      // A command may have started while the model changed.
      requireNoCommand(session);
      void (async () => session.compact(customInstructions))().catch((error) => {
        const { compaction } = activity.of(sessionId);
        const current = compaction === earlier ? undefined : compaction;
        // Pi already reported how this one ended.
        if (['completed', 'failed', 'aborted'].includes(current?.phase)) return;
        activity.publishCompaction(sessionId, cwd, {
          phase: 'failed',
          reason: 'manual',
          startedAt: current?.startedAt,
          completedAt: Date.now(),
          message: redactAttachmentPaths(error instanceof Error ? error.message : 'Compaction failed.'),
          willRetry: false,
        });
        residency.idle.touch(sessionId);
      });
      return { accepted: true };
    },
  };
};
