import { toast } from '@/components/ui';
import { formatSessionCount } from '@/lib/sessionRetention';
import { useSessionUIStore } from '@/sync/session-ui-store';

/** Deletes sessions for good and says how it went. */
export const deleteSessionsAndTell = async (ids: string[]): Promise<void> => {
  const { deletedIds, failedIds } = await useSessionUIStore.getState().deleteSessions(ids);
  if (deletedIds.length > 0) toast.success(`Deleted ${formatSessionCount(deletedIds.length)}`);
  if (failedIds.length > 0) toast.error(`Failed to delete ${formatSessionCount(failedIds.length)}`);
};
