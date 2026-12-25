import React from 'react';

import { normalizePath } from '@/lib/pathNormalization';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { clearLastActiveSession, readLastActiveSession } from '@/sync/last-session-cache';
import { loadSessionCatalog } from '@/sync/session-catalog-access';
import { useSessionUIStore } from '@/sync/session-ui-store';

/** A list that hangs must not keep the person behind the logo. */
const COVER_TIMEOUT_MS = 6_000;

/**
 * Reopens the session that was open on the launch server last time, once that
 * server's own list says it still exists. Later switches of server keep their
 * session in memory instead. Returns whether the app should stay covered: a
 * new-session draft opens by itself until the answer is in. A recovery shows
 * the app, so it ends the cover for good.
 */
export function useLastSessionRestore({ enabled, isConnected, isRecovering, epoch }: {
  enabled: boolean;
  isConnected: boolean;
  isRecovering: boolean;
  epoch: number;
}): boolean {
  const [isCovering, setIsCovering] = React.useState(enabled);
  const isDone = React.useRef(!enabled);

  React.useEffect(() => {
    if (isRecovering) setIsCovering(false);
  }, [isRecovering]);

  React.useEffect(() => {
    if (!isConnected || isDone.current) return;
    const finish = () => {
      isDone.current = true;
      setIsCovering(false);
    };
    const runtimeKey = getRuntimeKey();
    const last = readLastActiveSession(runtimeKey);
    // Only the list of its own folder can tell whether the session still exists.
    const directory = normalizePath(last?.directory ?? null);
    if (useSessionUIStore.getState().currentSessionId || !last || !directory) return finish();

    let cancelled = false;
    const timeout = window.setTimeout(() => setIsCovering(false), COVER_TIMEOUT_MS);
    void loadSessionCatalog([directory]).catch(() => null).then((listing) => {
      if (cancelled) return;
      // A list that failed, or came from another server, says nothing: the next connect asks again.
      if (!listing || listing.stale || !listing.readyDirectories.has(directory)) return setIsCovering(false);
      finish();
      const session = listing.catalog.byId.get(last.sessionId);
      const { currentSessionId, setCurrentSession } = useSessionUIStore.getState();
      if (!session || session.archived) clearLastActiveSession(runtimeKey);
      else if (!currentSessionId) void setCurrentSession(session.id, session.directory ?? directory);
    });
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
    };
  }, [epoch, isConnected]);

  return isCovering && isConnected && !isRecovering;
}
