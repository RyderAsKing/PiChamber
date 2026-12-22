import { useEffect } from 'react';
import { getPiSessionStore } from '@/apps/pi-session-store';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useWorktreeStore } from '@/stores/useWorktreeStore';
import { listKnownSessionDirectories } from '@/sync/known-session-directories';

/**
 * Lists the sessions of every folder the sidebar knows, once the open session
 * is there. Mounted once per app by `SyncRuntimeEffects`. How many folders are
 * listed at a time is the store's concern.
 */
export const PiSessionCatalogFeeder: React.FC = () => {
  useEffect(() => {
    const store = getPiSessionStore();
    let lastSignature = '';

    const refresh = () => {
      const directories = listKnownSessionDirectories();
      // Reordering projects or finding the same worktrees again lists nothing.
      const signature = [...directories].sort().join('|');
      if (signature === lastSignature) return;

      // The folder in focus is listed by attaching to it. Until that settles,
      // the other folders would compete with the open chat for connections.
      const { connection, sessionsListStatus, selectedSessionId, focusPending, catalog } = store.getState();
      const isOpening = selectedSessionId && focusPending && sessionsListStatus !== 'failed';
      if (connection !== 'ready' || sessionsListStatus === 'loading' || isOpening) return;

      lastSignature = signature;
      // Another caller's listing is not started again. A failed one is retried
      // when the folders change.
      const missing = directories.filter((directory) => {
        const status = catalog.listStatusByDirectory.get(directory);
        return status !== 'ready' && status !== 'loading';
      });
      if (missing.length > 0) void store.refreshAllDirectoryCatalogs(missing);
    };

    refresh();
    const unsubscribes = [
      useProjectsStore.subscribe(refresh),
      useWorktreeStore.subscribe(refresh),
      // A remote server's home arrives after mount.
      useDirectoryStore.subscribe((state, previous) => {
        if (state.homeDirectory !== previous.homeDirectory) refresh();
      }),
      store.subscribe(refresh, 'chrome'),
    ];
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, []);

  return null;
};
