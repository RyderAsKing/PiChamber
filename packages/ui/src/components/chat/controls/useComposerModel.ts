import React from 'react';
import { configurableThinkingLevels, parsePiThinkingLevel, resolveComposerThinkingForModel } from '@/lib/pi/thinking';
import type { PiThinkingLevel } from '@/lib/pi/types';
import { useConfigStore } from '@/stores/useConfigStore';
import { useUIStore } from '@/stores/useUIStore';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { useSelectionStore } from '@/sync/selection-store';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSessionRenderable } from '@/sync/sync-context';
import { useSync } from '@/sync/use-sync';
import { replacesComposerSelection, type ComposerSelection } from '../model-selection-sync';

/** The model and thinking level the composer sends with, kept in step with the open chat. */
export function useComposerModel() {
  const providers = useConfigStore((state) => state.providers);
  const providerId = useConfigStore((state) => state.currentProviderId);
  const modelId = useConfigStore((state) => state.currentModelId);
  const thinking = parsePiThinkingLevel(useConfigStore((state) => state.currentVariant)) ?? undefined;
  const directory = useConfigStore((state) => state.activeDirectoryKey);
  const defaultThinking = useConfigStore((state) => state.settingsDefaultThinking);
  const defaultThinkingByModel = useConfigStore((state) => state.settingsDefaultThinkingByModel);
  const { selectModel, setCurrentVariant } = useConfigStore.getState();
  const sessionId = useSessionUIStore((state) => state.currentSessionId);
  const ready = useSelectionStore((state) => state.hasHydrated) && providers.length > 0;
  const { getSessionModelSelection, saveSessionModelSelection } = useSelectionStore.getState();
  const sync = useSync();
  const sessionReady = useSessionRenderable(sessionId ?? '');
  const session = usePiSessionSnapshot(
    (state) => (sessionId ? state.reducer.bySession.get(sessionId) ?? null : null),
    (previous, next) => previous?.model?.providerId === next?.model?.providerId
      && previous?.model?.modelId === next?.model?.modelId
      && previous?.thinking === next?.thinking
      && previous?.extensionModelSequence === next?.extensionModelSequence,
    sessionId ? `session:${sessionId}` : '*',
  );

  const findModel = (provider: string, model: string) =>
    providers.find((entry) => entry.id === provider)?.models.find((entry) => entry.id === model);
  const levelsOf = (provider: string, model: string) => configurableThinkingLevels(findModel(provider, model));
  const defaultLevel = (provider: string, model: string, previousThinking?: PiThinkingLevel) => resolveComposerThinkingForModel({
    ...findModel(provider, model), providerId: provider, modelId: model, defaultThinking, defaultThinkingByModel, previousThinking,
  });
  /** The level the composer has with this model, or would have once it is picked. */
  const thinkingFor = (provider: string, model: string) =>
    provider === providerId && model === modelId ? thinking : defaultLevel(provider, model, thinking);

  React.useEffect(() => {
    if (ready && sessionId && !sessionReady) void sync.ensureSessionRenderable(sessionId);
  }, [ready, sessionId, sessionReady, sync]);

  // What the open chat was last seen to use. A pick not sent yet leaves it alone,
  // so a difference means it changed elsewhere: an extension's command, another device.
  const seen = React.useRef<{ sessionId: string; selection: ComposerSelection | null; extensionSequence?: number } | null>(null);
  React.useEffect(() => {
    if (!sessionId) seen.current = null;
    if (!sessionId || !ready || !sessionReady) return;
    const opened = seen.current?.sessionId !== sessionId;
    const model = session?.model ?? (opened ? getSessionModelSelection(sessionId) : null);
    const selection = model ? { providerId: model.providerId, modelId: model.modelId, thinking: session?.thinking } : null;
    const extensionSequence = session?.extensionModelSequence;
    if (selection && (opened || replacesComposerSelection({
      session: selection,
      seen: seen.current?.selection ?? null,
      composer: { providerId, modelId, thinking },
      byExtension: extensionSequence !== undefined && extensionSequence !== seen.current?.extensionSequence,
    }))) {
      // The provider may still be loading: this runs again when the list changes.
      if (!providers.some((provider) => provider.id === selection.providerId)) return;
      if (findModel(selection.providerId, selection.modelId)) {
        if (selection.providerId !== providerId || selection.modelId !== modelId) selectModel(selection.providerId, selection.modelId);
        saveSessionModelSelection(sessionId, selection.providerId, selection.modelId);
        setCurrentVariant(levelsOf(selection.providerId, selection.modelId).find((level) => level === selection.thinking));
      }
    }
    seen.current = { sessionId, selection, extensionSequence };
  });

  // A model starts at the chat's level, or at its default in a new one. That happens
  // once: Default chosen afterwards stays Default.
  const startLevel = (provider: string, model: string) => (sessionId ? session?.thinking : defaultLevel(provider, model));
  const startKey = (provider: string, model: string) => [directory, sessionId, provider, model, startLevel(provider, model)].join('\n');
  const started = React.useRef('');
  React.useEffect(() => {
    if (!ready || !findModel(providerId, modelId)) return;
    const key = startKey(providerId, modelId);
    const starts = started.current !== key;
    started.current = key;
    const levels = levelsOf(providerId, modelId);
    if (thinking && !levels.includes(thinking)) setCurrentVariant(defaultLevel(providerId, modelId, thinking));
    else if (!thinking && starts) setCurrentVariant(levels.find((level) => level === startLevel(providerId, modelId)));
  });

  return {
    providerId,
    modelId,
    thinking,
    levels: levelsOf(providerId, modelId),
    levelsOf,
    thinkingFor,
    setThinking: setCurrentVariant,
    /** Uses this model from the next message on. `level` is one chosen for it in the picker; null is Default. */
    pickModel: (provider: string, model: string, level?: PiThinkingLevel | null) => {
      const next = level === undefined ? thinkingFor(provider, model) : level ?? undefined;
      started.current = startKey(provider, model);
      selectModel(provider, model);
      setCurrentVariant(next);
      if (sessionId) saveSessionModelSelection(sessionId, provider, model);
      useUIStore.getState().addRecentModel(provider, model);
    },
  };
}

export type ComposerModel = ReturnType<typeof useComposerModel>;
