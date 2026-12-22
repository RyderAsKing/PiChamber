import { useSessionUIStore } from '@/sync/session-ui-store';
import { usePiConnectionState, useSessionStatus, useSessionMessages } from '@/sync/sync-context';
import { isSessionAssistantWorking } from '@/components/chat/lib/turns/assistantWorkingState';

type SessionActivityPhase = 'idle' | 'busy' | 'retry';

/** What the open session is doing, as far as a live connection confirms it. */
export function useCurrentSessionActivity(): { phase: SessionActivityPhase } {
  const sessionId = useSessionUIStore((state) => state.currentSessionId) ?? '';
  const directory = useSessionUIStore((state) => state.currentSessionDirectory) ?? undefined;
  const connection = usePiConnectionState();
  const status = useSessionStatus(sessionId, directory);
  const lastMessage = useSessionMessages(sessionId, directory).at(-1);

  // The trailing assistant message only stands in while no status has arrived.
  const hasPendingAssistant = !status
    && lastMessage?.role === 'assistant'
    && typeof lastMessage.time?.completed !== 'number';
  const authoritativeWorking = status !== undefined && status.type !== 'idle';
  if (!sessionId || !isSessionAssistantWorking({ connection, authoritativeWorking, hasPendingAssistant })) {
    return { phase: 'idle' };
  }
  return { phase: status?.type === 'retry' ? 'retry' : 'busy' };
}
