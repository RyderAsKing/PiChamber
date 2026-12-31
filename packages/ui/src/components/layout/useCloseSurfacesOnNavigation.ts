import React from 'react';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionUIStore } from '@/sync/session-ui-store';

/**
 * Picking a session or opening a new one leaves the full-page surfaces
 * (Archive) and, in a narrow window, the sidebar that lies over the chat.
 */
export const useCloseSurfacesOnNavigation = (sidebarCovers: boolean) => {
  React.useEffect(() => {
    return useSessionUIStore.subscribe((state, prev) => {
      const sessionSelected = Boolean(state.currentSessionId) && state.currentSessionId !== prev.currentSessionId;
      // Compared by identity: opening a draft while one is open is a new draft.
      const draftOpened = Boolean(state.newSessionDraft?.open) && state.newSessionDraft !== prev.newSessionDraft;
      if (!sessionSelected && !draftOpened) return;
      const { closeMainSurfaces, setSidebarOpen } = useUIStore.getState();
      closeMainSurfaces();
      if (sidebarCovers) setSidebarOpen(false);
    });
  }, [sidebarCovers]);

  // It starts closed when the window narrows, and comes back when it widens.
  React.useEffect(() => {
    if (!sidebarCovers || !useUIStore.getState().isSidebarOpen) return;
    useUIStore.setState({ isSidebarOpen: false, sidebarWaitsForRoom: true });
    return () => {
      useUIStore.setState({ isSidebarOpen: true, sidebarWaitsForRoom: false });
    };
  }, [sidebarCovers]);
};
