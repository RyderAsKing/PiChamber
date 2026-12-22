import { useSessionUnseenCount } from '@/sync/notification-store';
import { useGlobalSessionStatus, useSessionPendingInput } from '@/sync/sync-context';
import { formatNeedsInputLabel, resolveSessionAttention } from '../sessionAttention';

/** What a session's row should draw attention to, wherever sessions are listed. */
export const useSessionAttention = (sessionId: string, isActive: boolean) => {
  const status = useGlobalSessionStatus(sessionId)?.type;
  const isWorking = status === 'busy' || status === 'retry';
  const unseenCount = useSessionUnseenCount(sessionId);
  const pendingInput = useSessionPendingInput(sessionId);
  const attention = resolveSessionAttention({ pendingInput, isStreaming: isWorking, unseenCount, isActive });
  return {
    isWorking,
    isUnread: attention === 'unread',
    /** Why the session waits on the user, or null. */
    needsInput: attention === 'needs-input' && pendingInput ? formatNeedsInputLabel(pendingInput.kind, pendingInput.count) : null,
  };
};
