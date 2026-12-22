import { useSessionUIStore } from '@/sync/session-ui-store';
import { usePiConnectionState, useSessionStatus } from '@/sync/sync-context';
import { isSessionAssistantWorking } from '@/components/chat/lib/turns/assistantWorkingState';

/** What the open session is doing, as far as a live connection confirms it. */
export function useCurrentSessionActivity(): { phase: 'idle' | 'busy' | 'retry' } {
  const { type } = useSessionStatus(useSessionUIStore((state) => state.currentSessionId) ?? '');
  const connection = usePiConnectionState();
  const isWorking = isSessionAssistantWorking({
    connection,
    authoritativeWorking: type !== 'idle',
    // The status is always known here, so the transcript does not have to stand in for it.
    hasPendingAssistant: false,
  });
  if (!isWorking) return { phase: 'idle' };
  return { phase: type === 'retry' ? 'retry' : 'busy' };
}
