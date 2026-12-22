import React from 'react';

import { isCapacitorApp } from '@/lib/platform';
import { useSessionUIStore } from '@/sync/session-ui-store';

import { parseDeepLink, type DeepLinkIntent } from './deepLinks';
import type { MobileAppActions } from './mobileAppContext';

/**
 * Applies deep links (from widgets, Live Activities and outside links). A link
 * that arrives before the app is connected, or before the panels it opens are
 * mounted, waits here; it outlives the connect flow and a remounted session
 * provider. Only the newest one waits.
 */

type DeepLinkShell = Pick<MobileAppActions, 'openChanges' | 'openFiles' | 'openSettings' | 'openInstances' | 'openUpdate'> & {
  openSessions: () => void;
};

let shell: DeepLinkShell | null = null;
let ready = false;
let pending: DeepLinkIntent | null = null;

/** Whether the intent could be applied yet. */
const execute = (intent: DeepLinkIntent): boolean => {
  if (intent.type === 'session') {
    void useSessionUIStore.getState().setCurrentSession(intent.sessionId, intent.directory ?? null);
    return true;
  }
  if (intent.type === 'new-session') {
    const store = useSessionUIStore.getState();
    store.openNewSessionDraft();
    if (intent.directory || intent.projectId) {
      store.setNewSessionDraftTarget({
        directoryOverride: intent.directory ?? null,
        projectId: intent.projectId ?? null,
        selectedProjectId: intent.projectId ?? null,
      });
    }
    return true;
  }
  if (!shell) return false;
  switch (intent.type) {
    case 'sessions':
      shell.openSessions();
      return true;
    case 'changes':
      shell.openChanges({ diffPath: intent.path, staged: intent.staged });
      return true;
    case 'settings':
      shell.openSettings(intent.section);
      return true;
    case 'view':
      if (intent.target === 'files') shell.openFiles();
      // Not every build has these two; then there is nothing to open.
      if (intent.target === 'instances') shell.openInstances?.();
      if (intent.target === 'update') shell.openUpdate?.();
      return true;
  }
};

const flush = (): void => {
  if (ready && pending && execute(pending)) pending = null;
};

const applyDeepLinkUrl = (raw: string | null | undefined): void => {
  pending = parseDeepLink(raw) ?? pending;
  flush();
};

/** For the component that owns the panels: applies the links that open them, and any that waited for it. */
export const useDeepLinkShell = (next: DeepLinkShell): void => {
  React.useEffect(() => {
    shell = next;
    flush();
    return () => { shell = null; };
  }, [next]);
};

/** Listens for opened links from the start, so one that launched the app is not lost while it connects. */
export const useDeepLinkSource = (options: { ready: boolean }): void => {
  const { ready: isReady } = options;

  React.useEffect(() => {
    ready = isReady;
    flush();
  }, [isReady]);

  React.useEffect(() => {
    if (!isCapacitorApp()) return;
    let disposed = false;
    const cleanup: Array<() => void> = [];

    void import('@capacitor/app')
      .then(async ({ App }) => {
        if (disposed) return;
        const handle = await App.addListener('appUrlOpen', (event) => {
          applyDeepLinkUrl(event?.url);
        });
        if (disposed) {
          void handle.remove();
          return;
        }
        cleanup.push(() => void handle.remove());
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      cleanup.forEach((remove) => remove());
    };
  }, []);
};
