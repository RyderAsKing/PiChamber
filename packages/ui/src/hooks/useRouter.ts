import React from 'react';

import { getPiSessionStore } from '@/apps/pi-session-store';
import { parseRoute, updateBrowserURL, type AppRoute } from '@/lib/router';
import { routeSessionIdForState } from '@/lib/router/session-intent';
import { resolveSettingsSlug } from '@/lib/settings/metadata';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionUIStore } from '@/sync/session-ui-store';

const currentRoute = (): AppRoute => {
  const { currentSessionId, newSessionDraft } = useSessionUIStore.getState();
  const { isSettingsDialogOpen, settingsPage } = useUIStore.getState();
  return {
    sessionId: routeSessionIdForState({
      currentSessionId,
      piSelectedSessionId: getPiSessionStore().getState().selectedSessionId,
      draft: newSessionDraft,
    }),
    settingsPage: isSettingsDialogOpen ? settingsPage : null,
  };
};

/** Shows what the address names. An address without a session keeps the open one. */
const showRoute = ({ sessionId, settingsPage }: AppRoute): void => {
  const sessions = useSessionUIStore.getState();
  if (sessionId && (sessionId !== sessions.currentSessionId || sessionId !== getPiSessionStore().getState().selectedSessionId)) {
    sessions.setCurrentSession(sessionId, sessions.getDirectoryForSession(sessionId));
  }
  const ui = useUIStore.getState();
  if (settingsPage) ui.setSettingsPage(resolveSettingsSlug(settingsPage));
  ui.setSettingsDialogOpen(settingsPage !== null);
};

/** Keeps the address bar and the open session and settings page in step. */
export function useRouter(): void {
  React.useEffect(() => {
    let isShowing = false;
    let shown = currentRoute();

    const show = (route: AppRoute) => {
      isShowing = true;
      try {
        showRoute(route);
      } finally {
        isShowing = false;
        shown = currentRoute();
      }
    };
    const sync = () => {
      if (isShowing) return;
      const next = currentRoute();
      if (next.sessionId === shown.sessionId && next.settingsPage === shown.settingsPage) return;
      // Settings pages are steps Back returns to; switching sessions is not.
      const replace = next.settingsPage === shown.settingsPage;
      shown = next;
      updateBrowserURL(next, { replace });
    };

    const linked = parseRoute();
    if (linked.sessionId || linked.settingsPage) {
      show(linked);
      // The linked session may still be loading, so the address keeps it.
      updateBrowserURL({ ...currentRoute(), sessionId: linked.sessionId ?? shown.sessionId }, { replace: true });
    }

    const back = () => show(parseRoute());
    const unsubscribe = [
      useSessionUIStore.subscribe(sync),
      getPiSessionStore().subscribe(sync),
      useUIStore.subscribe(sync),
    ];
    window.addEventListener('popstate', back);
    return () => {
      unsubscribe.forEach((stop) => stop());
      window.removeEventListener('popstate', back);
    };
  }, []);
}
