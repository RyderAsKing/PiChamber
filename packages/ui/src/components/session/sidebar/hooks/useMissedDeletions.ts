import React from 'react';
import { getPiSessionStore } from '@/apps/pi-session-store';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { resolveGlobalSessionDirectory } from '@/lib/chat/sessionDirectory';
import type { Session } from '@/lib/chat/types';

/**
 * A session the server listed before and no longer lists was deleted while
 * this device was not told. It goes through the store's shared deletion, which
 * also drops its drafts and pin and keeps late responses from bringing it back.
 * `sessions` is everything the server listed: a session that only left the
 * sidebar, because its folder was closed, is not deleted.
 */
export const useMissedDeletions = (enabled: boolean, sessions: readonly Session[]): void => {
  const previousRef = React.useRef<{ runtimeKey: string; directories: Map<string, string> } | null>(null);
  React.useEffect(() => {
    if (!enabled) return;
    const runtimeKey = getRuntimeKey();
    const directories = new Map<string, string>();
    for (const session of sessions) {
      const directory = resolveGlobalSessionDirectory(session);
      if (directory) directories.set(session.id, directory);
    }
    const previous = previousRef.current;
    previousRef.current = { runtimeKey, directories };
    if (previous?.runtimeKey !== runtimeKey) return;
    for (const [sessionId, directory] of previous.directories) {
      if (!directories.has(sessionId)) getPiSessionStore().commitMissedDeletion(sessionId, directory);
    }
  }, [enabled, sessions]);
};
