import React from 'react';
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts';
import { usePwaManifestSync } from '@/hooks/usePwaManifestSync';
import { useQueuedMessageAutoSend } from '@/hooks/useQueuedMessageAutoSend';
import { useSessionAutoCleanup } from '@/hooks/useSessionAutoCleanup';
import { useWindowControlsOverlayLayout } from '@/hooks/useWindowControlsOverlayLayout';
import { useDesktopMenuActions } from '@/hooks/useDesktopMenuActions';
import { markSessionViewed } from '@/sync/notification-store';
import { getPiSessionStore } from '@/apps/pi-session-store';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useConfigStore } from '@/stores/useConfigStore';
import { isNewSessionDraftActive } from '@/lib/router/session-intent';
import { normalizePath } from '@/lib/pathNormalization';
import { PiSessionCatalogFeeder } from '@/sync/pi-session-catalog-feeder';
import { WorktreeDiscovery } from '@/sync/worktree-discovery';
import { useConfigStoreReconciliation } from '@/apps/useConfigStoreReconciliation';
import { useMiniChatPresence } from '@/apps/miniChatPresence';

/** The session store's state, without a render for every streamed token. */
const useSessionChrome = () => {
  const store = getPiSessionStore();
  const subscribe = React.useCallback((listener: () => void) => store.subscribe(listener, 'chrome'), [store]);
  return React.useSyncExternalStore(subscribe, store.getState, store.getState);
};

export function SyncRuntimeEffects({ embeddedBackgroundWorkEnabled }: {
  embeddedBackgroundWorkEnabled: boolean;
}) {
  useSessionAutoCleanup(embeddedBackgroundWorkEnabled);
  useQueuedMessageAutoSend(embeddedBackgroundWorkEnabled);

  // Every app fills the catalog, whatever its background work.
  return <PiSessionCatalogFeeder />;
}

/**
 * Bridges the Pi-native runtime into the restored session UI stores. The
 * user-owned project store chooses the directory; the daemon must never create
 * or resurrect a visible project from its process working directory.
 */
const PiSessionBootstrapBridge: React.FC = () => {
  const { selectedSessionId, directory, connection, focusPending } = useSessionChrome();

  React.useEffect(() => {
    if (!directory) return;
    // Focus moved again after this render (mobile's folder focus runs in the
    // same commit). Skip the stale value; the store already scheduled a
    // render with the new one. Writing it back would start a ping-pong.
    if (normalizePath(getPiSessionStore().getState().directory) !== normalizePath(directory)) return;
    const currentDirectory = useDirectoryStore.getState().currentDirectory;
    if (normalizePath(currentDirectory) !== normalizePath(directory)) {
      useDirectoryStore.getState().setDirectory(directory);
    }
    void useConfigStore.getState().activateDirectory(directory);
  }, [directory]);

  // The open session as the UI store has it, project switches and "none" too.
  React.useEffect(() => {
    // Still finding out which one: keep the chat on its loader, not on empty.
    if (focusPending) return;
    const ui = useSessionUIStore.getState();
    if (!selectedSessionId || !directory) {
      if (connection === 'loading') return;
      if (ui.currentSessionId !== null || ui.currentSessionDirectory !== null) {
        useSessionUIStore.setState({ currentSessionId: null, currentSessionDirectory: null });
      }
      return;
    }
    // A user-opened draft is a blank-chat navigation intent. A stale URL or
    // background folder selection must not force-open a resident session and
    // dismiss it; genuine deep links are applied before a draft exists.
    if (isNewSessionDraftActive(ui.newSessionDraft, ui.currentSessionId)) return;
    if (ui.currentSessionId !== selectedSessionId || ui.currentSessionDirectory !== directory) {
      // Not `setCurrentSession`, whose work the session store has done; so an
      // open draft has to be closed here.
      ui.closeNewSessionDraft();
      useSessionUIStore.setState({
        currentSessionId: selectedSessionId,
        currentSessionDirectory: directory,
      });
      markSessionViewed(selectedSessionId);
    }
  }, [selectedSessionId, directory, connection, focusPending]);

  return null;
};

/** Loads the app's configuration and keeps it loaded across reconnects. */
export const ConfigStoreBootstrap: React.FC = () => {
  const { connection, directory } = useSessionChrome();
  const initializeApp = useConfigStore((state) => state.initializeApp);
  const isInitialized = useConfigStore((state) => state.isInitialized);
  const isConnected = useConfigStore((state) => state.isConnected);
  const loadProviders = useConfigStore((state) => state.loadProviders);
  const providersCount = useConfigStore((state) => state.providers.length);

  useConfigStoreReconciliation({ connection, isInitialized, isConnected, initializeApp });

  React.useEffect(() => {
    if (!directory || connection !== 'ready' || !isConnected) return;
    if (providersCount === 0) void loadProviders({ source: 'webApp:recovery' });
  }, [isConnected, loadProviders, connection, directory, providersCount]);

  return null;
};

export function SyncAppEffects({ embeddedBackgroundWorkEnabled }: {
  embeddedBackgroundWorkEnabled: boolean;
}) {
  usePwaManifestSync();
  useWindowControlsOverlayLayout();
  useKeyboardShortcuts();
  useDesktopMenuActions();
  useMiniChatPresence();

  return (
    <>
      <ConfigStoreBootstrap />
      <SyncRuntimeEffects embeddedBackgroundWorkEnabled={embeddedBackgroundWorkEnabled} />
      <PiSessionBootstrapBridge />
      <WorktreeDiscovery />
    </>
  );
}
