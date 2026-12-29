import React from 'react';

import { getPiSessionStore } from '@/apps/pi-session-store';
import { NotificationOpenSessionBridge } from '@/components/chat/NeedsInputAlerts';
import { MiniChatLayout } from '@/components/mini-chat/MiniChatLayout';
import { PerfHudHost } from '@/components/perf/PerfHudHost';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { registerRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { RuntimeAPIProvider } from '@/contexts/RuntimeAPIProvider';
import { useMiniChatKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts';
import { WindowTitleEffect } from '@/hooks/useWindowTitle';
import { MotionPauseEffect } from '@/hooks/useMotionPaused';
import type { RuntimeAPIs } from '@/lib/api/types';
import { useConfigStore } from '@/stores/useConfigStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { PiSessionProvider } from '@/sync/pi-session-context';
import { focusPreferenceForDirectory } from '@/sync/pi-session-focus-preference';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSessions } from '@/sync/sync-context';
import { showSession } from '@/sync/session-actions';
import { ConfigStoreBootstrap, SyncRuntimeEffects } from './AppEffects';
import { usePublishMiniChatPresence } from './miniChatPresence';
import { useAppFontEffects } from './useAppFontEffects';

const UNAVAILABLE_AFTER_MS = 5_000;
const SPLASH_READY_MS = 100;
const SPLASH_GRACE_MS = 1_500;
const SPLASH_FADE_MS = 300;

/** What this window was opened for, from its address. */
type Target = {
  mode: 'session' | 'draft';
  sessionId: string | null;
  directory: string | null;
  projectId: string | null;
};

const readTarget = (): Target => {
  const params = new URLSearchParams(window.location.search);
  const read = (name: string) => params.get(name)?.trim() || null;
  return {
    mode: params.get('mode') === 'session' ? 'session' : 'draft',
    sessionId: read('sessionId'),
    directory: read('directory'),
    projectId: read('projectId'),
  };
};

/** Opens the target's session once it is listed. Says when it could not be found. */
const useOpenSession = ({ mode, sessionId, directory }: Target): boolean => {
  const sessions = useSessions();
  const currentSessionId = useSessionUIStore((state) => state.currentSessionId);
  const isOpened = React.useRef(false);
  const [isUnavailable, setIsUnavailable] = React.useState(false);
  const listed = sessions.find((entry) => entry.id === sessionId);

  React.useEffect(() => {
    if (mode === 'session' && directory) useDirectoryStore.getState().setDirectory(directory);
  }, [directory, mode]);

  React.useEffect(() => {
    if (isOpened.current || mode !== 'session' || !sessionId) return;
    if (!currentSessionId && !listed) {
      void showSession(sessionId);
      return;
    }
    isOpened.current = true;
    if (!currentSessionId) useSessionUIStore.getState().setCurrentSession(sessionId, listed?.directory ?? directory);
  }, [currentSessionId, directory, listed, mode, sessionId]);

  const isMissing = mode === 'session' && !currentSessionId && !listed;
  React.useEffect(() => {
    if (!isMissing) return;
    const timer = setTimeout(() => setIsUnavailable(true), UNAVAILABLE_AFTER_MS);
    return () => {
      clearTimeout(timer);
      setIsUnavailable(false);
    };
  }, [isMissing]);
  return isUnavailable;
};

/** Keeps a new-session draft open in the target's folder, and this window in the draft's folder. */
const useOpenDraft = ({ mode, directory, projectId }: Target): void => {
  const currentDirectory = useDirectoryStore((state) => state.currentDirectory);
  const isInSession = useSessionUIStore((state) => Boolean(state.currentSessionId));
  const draft = useSessionUIStore((state) => (state.newSessionDraft.open ? state.newSessionDraft : null));
  const draftDirectory = draft?.directoryOverride;
  const isDraftOpen = Boolean(draft);

  React.useEffect(() => {
    if (mode !== 'draft' || isInSession) return;
    if (!isDraftOpen) {
      useSessionUIStore.getState().openNewSessionDraft({ selectedProjectId: projectId, directoryOverride: directory });
    } else if (draftDirectory && draftDirectory !== currentDirectory) {
      useDirectoryStore.getState().setDirectory(draftDirectory);
    }
  }, [currentDirectory, directory, draftDirectory, isDraftOpen, isInSession, mode, projectId]);
};

/** Fades out the page's own splash (mini-chat.html) once its content shows, or after a grace time. */
const useDismissSplash = ({ mode, sessionId }: Target): void => {
  const isInitialized = useConfigStore((state) => state.isInitialized);
  const isReady = useSessionUIStore((state) => (
    mode === 'session' ? state.currentSessionId === sessionId : state.newSessionDraft.open
  ));
  React.useEffect(() => {
    if (!isInitialized) return;
    const timer = setTimeout(() => {
      const splash = document.getElementById('initial-loading');
      splash?.classList.add('fade-out');
      setTimeout(() => splash?.remove(), SPLASH_FADE_MS);
    }, isReady ? SPLASH_READY_MS : SPLASH_GRACE_MS);
    return () => clearTimeout(timer);
  }, [isInitialized, isReady]);
};

const MiniChatWindow: React.FC<{ target: Target }> = ({ target }) => {
  const isUnavailable = useOpenSession(target);
  useOpenDraft(target);
  useDismissSplash(target);
  usePublishMiniChatPresence();
  React.useEffect(() => void useConfigStore.getState().initializeApp(), []);
  return <MiniChatLayout mode={target.mode} unavailable={isUnavailable} />;
};

export function ElectronMiniChatApp({ apis }: { apis: RuntimeAPIs }) {
  const [target] = React.useState(readTarget);
  const currentDirectory = useDirectoryStore((state) => state.currentDirectory);
  const directory = currentDirectory || target.directory;

  React.useEffect(() => {
    if (directory) void getPiSessionStore().focusProject(directory, focusPreferenceForDirectory(directory, target));
  }, [directory, target]);

  React.useEffect(() => {
    registerRuntimeAPIs(apis);
    return () => registerRuntimeAPIs(null);
  }, [apis]);

  useAppFontEffects();
  useMiniChatKeyboardShortcuts();

  return (
    <ErrorBoundary>
      <PiSessionProvider directory={directory}>
        <RuntimeAPIProvider apis={apis}>
          <WindowTitleEffect />
          <MotionPauseEffect />
          <ConfigStoreBootstrap />
          <SyncRuntimeEffects embeddedBackgroundWorkEnabled />
          <NotificationOpenSessionBridge />
          <TooltipProvider delayDuration={300} skipDelayDuration={150}>
            <div className="h-full text-foreground bg-background">
              <MiniChatWindow target={target} />
              <Toaster />
              <PerfHudHost />
            </div>
          </TooltipProvider>
        </RuntimeAPIProvider>
      </PiSessionProvider>
    </ErrorBoundary>
  );
}
