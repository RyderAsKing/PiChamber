import React from 'react';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSessions } from '@/sync/sync-context';
import { PWA_RECENT_SESSIONS_STORAGE_KEY } from '@/lib/pwaKeys';
import { getSafeStorage } from '@/stores/utils/safeStorage';

type ManifestSyncWindow = Window & {
  __PICHAMBER_UPDATE_PWA_MANIFEST__?: () => void;
};

const MAX_RECENT_SHORTCUTS = 3;
const MAX_TITLE_LENGTH = 48;

/** The installed app's icon menu: the open session first, then the others in list order. */
const buildRecentShortcuts = (
  sessions: Array<{ id: string; title?: string }>,
  currentSessionId: string | null,
): Array<{ sessionId: string; title: string }> => {
  const current = sessions.filter((session) => session.id === currentSessionId);
  const others = sessions.filter((session) => session.id !== currentSessionId);
  return [...current, ...others].slice(0, MAX_RECENT_SHORTCUTS).map((session, index) => ({
    sessionId: session.id,
    title: session.title?.trim().replace(/\s+/g, ' ').slice(0, MAX_TITLE_LENGTH) || `Session ${index + 1}`,
  }));
};

/** Hands the shortcuts to `index.html`, which builds the web manifest from local storage. */
export const usePwaManifestSync = () => {
  const sessions = useSessions();
  const currentSessionId = useSessionUIStore((state) => state.currentSessionId);
  const signature = React.useMemo(
    () => JSON.stringify(buildRecentShortcuts(sessions, currentSessionId)),
    [currentSessionId, sessions],
  );

  React.useEffect(() => {
    if (signature === '[]') {
      getSafeStorage().removeItem(PWA_RECENT_SESSIONS_STORAGE_KEY);
    } else {
      getSafeStorage().setItem(PWA_RECENT_SESSIONS_STORAGE_KEY, signature);
    }
    (window as ManifestSyncWindow).__PICHAMBER_UPDATE_PWA_MANIFEST__?.();
  }, [signature]);
};
