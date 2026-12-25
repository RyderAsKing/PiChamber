import { toast } from '@/components/ui';
import { getSessionDisplayTitle } from '@/lib/chat/sessionTitle';
import type { Session } from '@/lib/chat/types';
import { formatSessionCount } from '@/lib/sessionRetention';
import { useSessionUIStore } from '@/sync/session-ui-store';
import type { DeleteRequest } from './sidebarContext';

/** Deletes sessions for good and says how it went. */
export const deleteSessionsAndTell = async (ids: string[]): Promise<void> => {
  const { deletedIds, failedIds } = await useSessionUIStore.getState().deleteSessions(ids);
  if (deletedIds.length > 0) toast.success(`Deleted ${formatSessionCount(deletedIds.length)}`);
  if (failedIds.length > 0) toast.error(`Failed to delete ${formatSessionCount(failedIds.length)}`);
};

/** The forks of a session, and theirs. They are archived and deleted with it. */
export const forksOf = (sessions: readonly Session[], sessionId: string): Session[] => {
  const forks = sessions.filter((session) => session.parentID === sessionId);
  return [...forks, ...forks.flatMap((fork) => forksOf(sessions, fork.id))];
};

/** What SessionDeleteDialog asks before a session and its forks go. */
export const sessionDeleteRequest = (session: Session, sessions: readonly Session[]): DeleteRequest => {
  const forks = forksOf(sessions, session.id);
  const withForks = forks.length > 0 ? ` and its ${forks.length} ${forks.length === 1 ? 'sub-task' : 'sub-tasks'}` : '';
  return {
    title: 'Delete session?',
    description: `"${getSessionDisplayTitle(session)}"${withForks} will be permanently deleted.`,
    run: () => void deleteSessionsAndTell([session.id, ...forks.map((fork) => fork.id)]),
  };
};
