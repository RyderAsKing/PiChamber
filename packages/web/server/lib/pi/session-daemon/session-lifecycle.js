// Making and removing sessions: new ones, the drafts behind a new-session
// screen, forks, and deletion.
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';

import { resolvePiChamberDataDir } from '../../pichamber-data-dir.js';
import { isPiThinkingLevel } from '../thinking-levels.js';
import { invalidArgument, isId, SessionDaemonProtocolError } from './ipc-protocol.js';
import { validatePiSessionJsonlDirectory } from './session-jsonl.js';
import { resolveEffectiveRetryLimit } from './session-retry-limits.js';

const isOptional = (value, isValid) => value === undefined || isValid(value);

const sameDirectory = (a, b) => (
  process.platform === 'win32'
    ? resolve(a).toLowerCase() === resolve(b).toLowerCase()
    : resolve(a) === resolve(b)
);

const validateCreation = ({ cwd, title, model, thinking, parentId, draft, draftSessionId, ...payload }) => {
  const maxRetries = payload.maxRetries ?? payload.retryLimit ?? payload.defaultRetryLimit;
  if (!isOptional(maxRetries, (limit) => Number.isInteger(limit) && limit >= 0 && limit <= 10)) {
    throw invalidArgument('The retry limit must be an integer between 0 and 10.');
  }
  if (!isOptional(cwd, isId)
    || !isOptional(title, (value) => isId(value, 256) && value.trim().length > 0)
    || !isOptional(thinking, isPiThinkingLevel)
    || !isOptional(model, (value) => typeof value?.providerId === 'string' && typeof value.modelId === 'string')
    || !isOptional(draft, (value) => typeof value === 'boolean')
    || !isOptional(draftSessionId, (value) => isId(value, 128))
    // A draft has no title, parent, or draft of its own yet.
    || (draft && [title, parentId, draftSessionId].some((value) => value !== undefined))) {
    throw invalidArgument('The requested session creation options are invalid.');
  }
  return maxRetries;
};

export const createSessionLifecycle = ({
  agentDir,
  directories,
  leases,
  residency,
  refresh,
  createRuntime,
  findStored,
  model: sessionModel,
  titles,
  detail,
  aliases,
  extensions,
  pendingInput,
  settleControls,
}) => {
  const { drafts, idle } = residency;

  /** Publish the name a new session has, and answer with the session. The answer's sequence covers the event. */
  const announce = (runtime, title) => {
    residency.activate(runtime);
    const { sessionId, sessionManager } = runtime.session;
    const name = title ?? sessionManager.getSessionName();
    if (name) titles.publishTitle(sessionId, name, runtime.cwd);
    return detail.describe(runtime);
  };

  /** Answer `{ discarded }`: a draft always goes, with its questions, surfaces, and anything running in it. */
  const discardDraft = async (sessionId) => {
    if (!drafts.has(sessionId)) return { discarded: false };
    await idle.disposeIfIdle(sessionId);
    return { discarded: !residency.find(sessionId) };
  };

  /**
   * Turn a draft into the session its send asks for, so what the draft's
   * controls did carries over. Null when it cannot be used, and the send
   * creates a session as usual.
   */
  const adoptDraft = async ({ draftSessionId: sessionId, title, model, thinking }, cwd, parent) => {
    const runtime = residency.find(sessionId);
    const isUsable = () => drafts.has(sessionId) && residency.find(sessionId) === runtime && !idle.isDisposing(sessionId);
    if (!runtime || !isUsable() || parent || !sameDirectory(runtime.cwd, cwd)) {
      void discardDraft(sessionId);
      return null;
    }
    idle.cancel(sessionId);
    // A control's command that still runs belongs to the draft, and so does a
    // turn it starts. The wait is bounded.
    await settleControls(sessionId);
    if (!isUsable()) return null;
    drafts.delete(sessionId);
    try {
      const { model: current, thinkingLevel } = runtime.session;
      await sessionModel.apply(runtime, {
        model: current?.provider === model?.providerId && current?.id === model?.modelId ? undefined : model,
        thinking: thinking === thinkingLevel ? undefined : thinking,
      });
    } catch (error) {
      drafts.add(sessionId);
      idle.touch(sessionId);
      throw error;
    }
    if (title) {
      runtime.session.sessionManager.appendSessionInfo(title);
      titles.notePlaceholder(sessionId, title);
    }
    idle.touch(sessionId);
    return announce(runtime, title);
  };

  /** The user's own Pi setting holds unless PiChamber has one. Set in memory only. */
  const applyRetryLimit = async ({ services }, requested) => {
    try {
      const maxRetries = await resolveEffectiveRetryLimit({ payloadRetryLimit: requested, dataDir: resolvePiChamberDataDir() });
      if (maxRetries !== undefined) services.settingsManager.applyOverrides({ retry: { maxRetries } });
    } catch {}
  };

  const create = async (payload) => {
    const maxRetries = validateCreation(payload);
    const title = payload.title?.trim();
    const isDraft = payload.draft === true;
    await refresh.applyPending();
    const cwd = await directories.resolveDirectory(payload.cwd);
    await validatePiSessionJsonlDirectory({ cwd, agentDir });
    const parent = payload.parentId === undefined ? undefined : await findStored(payload.parentId, cwd);
    if (payload.draftSessionId) {
      const adopted = await adoptDraft({ ...payload, title }, cwd, parent);
      if (adopted) return adopted;
    }
    directories.refuseSandboxed(cwd);

    // A draft's events are marked from the moment Pi gives it an id. So are
    // those of the runtime's first session, which the new one replaces.
    const marked = [];
    const markDraft = (manager) => {
      if (!isDraft) return;
      marked.push(manager.getSessionId());
      drafts.add(manager.getSessionId());
    };
    let runtime;
    try {
      runtime = await createRuntime({ cwd, agentDir, sessionFile: parent?.path }, { beforeSession: markDraft });
      await applyRetryLimit(runtime, maxRetries);
      const { cancelled } = await runtime.newSession({
        ...(parent ? { parentSession: parent.path } : {}),
        ...(title ? { setup: async (manager) => { manager.appendSessionInfo(title); } } : {}),
      });
      if (cancelled) throw new SessionDaemonProtocolError('SESSION_CREATE_CANCELLED', 'Pi cancelled session creation.');
      await leases.acquire({ cwd, sessionId: runtime.session.sessionId });
    } catch (error) {
      await Promise.resolve(runtime?.dispose()).catch(() => {});
      for (const id of marked) drafts.delete(id);
      throw error;
    }
    const { sessionId } = runtime.session;
    for (const id of marked) if (id !== sessionId) drafts.delete(id);
    try {
      await sessionModel.apply(runtime, payload);
    } catch (error) {
      await residency.discardFailedCreate(runtime);
      drafts.delete(sessionId);
      throw error;
    }
    if (title) titles.notePlaceholder(sessionId, title);
    residency.adopt(runtime);
    return isDraft ? detail.describe(runtime) : announce(runtime, title);
  };

  /** Fork at an entry, or at the current leaf (a clone). The runtime moves to the new session. */
  const fork = async ({ sessionId, messageId }, directory, { atLeaf = false } = {}) => {
    const runtime = await residency.open(sessionId, directory);
    const { sessionManager } = runtime.session;
    const requestedId = atLeaf ? sessionManager.getLeafId() : messageId;
    if (!isId(requestedId)) throw new SessionDaemonProtocolError('SESSION_TREE_NOT_FOUND', 'The Pi session has no fork point.');
    const entryId = atLeaf ? requestedId : aliases.resolve({ cwd: runtime.cwd, sessionId, requestedId, sessionManager });
    const { cancelled } = await runtime.fork(entryId, { position: 'at' });
    if (cancelled) throw new SessionDaemonProtocolError('SESSION_CREATE_CANCELLED', 'Pi cancelled session creation.');
    residency.activate(runtime);
    // The request holds the session it named, not this new one.
    idle.touch(runtime.session.sessionId);
    return detail.describe(runtime);
  };

  /**
   * Let a session that is still starting finish. Its extensions may wait for
   * an answer nobody gives a deleted session, so their questions are closed.
   */
  const settleOpening = async (sessionId) => {
    for (let opening = residency.opening(sessionId); opening; opening = residency.opening(sessionId)) {
      extensions.clearExtensionState(sessionId);
      const settled = opening.catch(() => {});
      if (pendingInput.hasHostedRequests(sessionId)) {
        await settled;
        return;
      }
      const question = pendingInput.nextHostedRequest(sessionId);
      await Promise.race([settled, question.asked]);
      question.cancel();
    }
  };

  const remove = async (sessionId, requestedDirectory) => {
    try {
      if (!await residency.retryFailedCreate(sessionId)) {
        throw new SessionDaemonProtocolError('RUNTIME_DISPOSAL_FAILED', 'The Pi session runtime could not be disposed.');
      }
      await settleOpening(sessionId);
      titles.forget(sessionId);
      const runtime = residency.find(sessionId);
      let cwd;
      if (runtime) {
        cwd = runtime.cwd;
        const file = runtime.session.sessionManager.getSessionFile();
        await residency.disposeForDeletion(runtime);
        if (file) await rm(file, { force: true });
      } else {
        const stored = await findStored(
          sessionId,
          requestedDirectory && await directories.resolveStoreDirectory(requestedDirectory),
          { forDeletion: true },
        );
        cwd = stored.directory;
        await leases.acquire({ cwd, sessionId });
        try {
          await rm(stored.path);
        } catch (error) {
          await leases.release({ cwd, sessionId });
          throw error;
        }
      }
      await leases.release({ cwd, sessionId });
      residency.forget({ cwd, sessionId });
    } finally {
      idle.cancel(sessionId);
    }
  };

  return { create, discardDraft, fork, remove };
};
