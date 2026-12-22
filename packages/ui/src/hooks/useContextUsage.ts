import React from 'react';
import { latestUsage, measureContext, type ContextUsage } from '@/lib/contextUsage';
import { useConfigStore } from '@/stores/useConfigStore';
import { useSessionMessageRecords } from '@/sync/sync-context';

/** How full a session's context window was at its newest answer, or null before one. */
export const useContextUsage = (sessionId: string | null | undefined): ContextUsage | null => {
  const records = useSessionMessageRecords(sessionId ?? '');
  const latest = React.useMemo(() => latestUsage(records), [records]);
  const { providerID = '', modelID = '' } = latest?.model ?? {};
  // Pi's own limit wins: a custom provider can run a known model with a smaller window.
  const contextLimit = useConfigStore((state) => (
    state.providers.find((entry) => entry.id === providerID)?.models.find((entry) => entry.id === modelID)?.limit?.context
    ?? ((modelID && state.getModelMetadata(providerID, modelID)?.limit?.context) || 0)
  ));
  const outputLimit = useConfigStore((state) => (modelID && state.getModelMetadata(providerID, modelID)?.limit?.output) || 0);
  return React.useMemo(() => latest && measureContext(latest, contextLimit, outputLimit), [contextLimit, latest, outputLimit]);
};
