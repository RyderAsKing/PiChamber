import { piClient } from '@/lib/pi/client';
import { isPiThinkingLevel } from '@/lib/pi/thinking';
import type { PiModelRef, PiThinkingLevel } from '@/lib/pi/types';
import { useConfigStore } from '@/stores/useConfigStore';
import { getEntry, isSessionGone, patchEntry, type OnDraftGone } from './draftRuntimeState';

/** Keeps a draft session's model and thinking and the composer's the same, whichever changes. */

/** How long a pushed value waits for its echo before a matching event counts as the runtime's own. */
const ECHO_TTL_MS = 5_000;

/**
 * The last value sent to the draft session whose echo has not come back. It
 * lapses, so an echo that never matches (the runtime clamped the thinking
 * level) cannot swallow a later change the runtime makes itself.
 */
interface PendingEcho { key: string; until: number }
const echoes: { model?: PendingEcho; thinking?: PendingEcho } = {};

const modelKey = (model: PiModelRef) => `${model.providerId}\n${model.modelId}`;
const isEcho = (echo: PendingEcho | undefined, key: string) => echo?.key === key && Date.now() < echo.until;

export const composerSelection = (): { model?: PiModelRef; thinking?: PiThinkingLevel } => {
  const { currentProviderId, currentModelId, currentVariant } = useConfigStore.getState();
  return {
    ...(currentProviderId && currentModelId ? { model: { providerId: currentProviderId, modelId: currentModelId } } : {}),
    ...(isPiThinkingLevel(currentVariant) ? { thinking: currentVariant } : {}),
  };
};

/** Send the composer's model and thinking to the draft session when they differ from its own. */
export const pushComposerSelection = (onGone: OnDraftGone) => {
  const entry = getEntry();
  // An extension chose a model the composer cannot show: pushing the
  // composer's would undo it.
  if (entry?.status !== 'ready' || !entry.sessionId || entry.modelUnlisted) return;
  const { sessionId, directory, runtimeKey } = entry;
  const { model, thinking } = composerSelection();
  const push = (kind: 'model' | 'thinking', key: string, request: Promise<unknown>) => {
    const echo = { key, until: Date.now() + ECHO_TTL_MS };
    echoes[kind] = echo;
    request.catch((error) => {
      // The send pushes the composer's selection again; nothing is lost.
      if (echoes[kind] === echo) delete echoes[kind];
      if (isSessionGone(error)) onGone(sessionId);
    });
  };
  if (model && (!entry.model || modelKey(model) !== modelKey(entry.model))) {
    patchEntry({ model });
    push('model', modelKey(model), piClient.setSessionModel({ sessionId, model }, { directory, runtimeKey }));
  }
  if (thinking && thinking !== entry.thinking) {
    patchEntry({ thinking });
    push('thinking', thinking, piClient.setSessionThinking({ sessionId, thinking }, { directory, runtimeKey }));
  }
};

const showThinking = (thinking: PiThinkingLevel | null | undefined) => {
  const config = useConfigStore.getState();
  if (thinking && config.currentVariant !== thinking && config.getCurrentModelVariants().includes(thinking)) {
    config.setCurrentVariant(thinking);
  }
};

/** The draft session changed its model on its own (an extension's command): the composer follows. */
export const adoptRuntimeModel = (model: PiModelRef) => {
  if (isEcho(echoes.model, modelKey(model))) {
    delete echoes.model;
    patchEntry({ model, modelUnlisted: false });
    return;
  }
  const config = useConfigStore.getState();
  const listed = config.providers.find((provider) => provider.id === model.providerId)
    ?.models?.some((candidate) => candidate.id === model.modelId) === true;
  patchEntry({ model, modelUnlisted: !listed });
  if (!listed || (config.currentProviderId === model.providerId && config.currentModelId === model.modelId)) return;
  config.selectModel(model.providerId, model.modelId);
  // Pi reports a command's thinking change before its model change, so the
  // thinking may have been skipped as unsupported by the previous model.
  // Take the runtime's now, or the composer would keep (and push back) its own.
  showThinking(getEntry()?.thinking);
};

export const adoptRuntimeThinking = (thinking: PiThinkingLevel) => {
  patchEntry({ thinking });
  // The daemon reports one level per change: after a push, the next report is
  // its answer, the level asked for or the one the model clamped it to. Either
  // way the echo is spent; a clamped level is adopted.
  const echo = isEcho(echoes.thinking, thinking);
  delete echoes.thinking;
  if (!echo) showThinking(thinking);
};

export const forgetEchoes = () => {
  delete echoes.model;
  delete echoes.thinking;
};
