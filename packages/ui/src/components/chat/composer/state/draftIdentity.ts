import { getEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { createChatDraftIdentity, type ChatDraftIdentity } from '@/lib/chatDraftPersistence';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useSessionUIStore } from '@/sync/session-ui-store';

/** The draft that belongs to what is open now: the session, or the new one being written. */
export function currentDraftIdentity(): ChatDraftIdentity | null {
  const { currentSessionId, getDirectoryForSession } = useSessionUIStore.getState();
  const sessionDirectory = currentSessionId ? getDirectoryForSession(currentSessionId) : null;
  return createChatDraftIdentity(getRuntimeKey(), sessionDirectory ?? getEffectiveDirectory(), currentSessionId);
}
