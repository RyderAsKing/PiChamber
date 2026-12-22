// The model and thinking level a session runs with.
import { clampThinkingLevel, getSupportedThinkingLevels, isPiThinkingLevel } from '../thinking-levels.js';
import { invalidArgument, SessionDaemonProtocolError } from './ipc-protocol.js';
import { modelRefOf } from './session-transcript.js';

const invalidModel = (message) => new SessionDaemonProtocolError('INVALID_MODEL', message);

export const validateThinking = (thinking) => {
  if (!isPiThinkingLevel(thinking)) throw invalidArgument('The requested thinking level is invalid.');
};

/** `isObserved(runtime)`: the runtime's events reach clients, so Pi's own `thinking_level_changed` does too. */
export const createSessionModel = ({ publish, isObserved }) => {
  const setModel = async ({ session, cwd }, requested) => {
    if (typeof requested?.providerId !== 'string' || typeof requested.modelId !== 'string') {
      throw invalidModel('The requested Pi model is invalid.');
    }
    const selected = session.modelRuntime.getModel(requested.providerId, requested.modelId);
    if (!selected) throw invalidModel('The requested Pi model is unavailable.');
    await session.setModel(selected);
    const model = modelRefOf(session.model);
    if (!model) throw invalidModel('Pi did not select a valid model.');
    publish('session.model', { model }, session.sessionId, cwd);
  };

  const setThinking = (runtime, thinking) => {
    validateThinking(thinking);
    const { session, cwd } = runtime;
    const { model } = session;
    // The session may hold an older copy of its model than the catalog does.
    const known = model && (session.modelRuntime.getModels().find(({ provider, id }) => provider === model.provider && id === model.id) ?? model);
    const before = session.thinkingLevel;
    session.setThinkingLevel(known?.reasoning || known?.thinkingLevelMap ? clampThinkingLevel(getSupportedThinkingLevels(known), thinking) : thinking);
    // One event per request: Pi publishes a change of a session clients see,
    // and nothing when the level stays the same.
    if (session.thinkingLevel !== before && isObserved(runtime)) return;
    publish('session.thinking', { thinking: session.thinkingLevel }, session.sessionId, cwd);
  };

  return {
    setModel,
    setThinking,
    /** Apply what a request asks for beside its main purpose. */
    async apply(runtime, { model, thinking }) {
      if (model) await setModel(runtime, model);
      if (thinking !== undefined) setThinking(runtime, thinking);
    },
  };
};
