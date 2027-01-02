import React from 'react';

import { getPiSessionStore } from '@/apps/pi-session-store';
import { NotificationOpenSessionBridge } from '@/components/chat/NeedsInputAlerts';
import { PerfHudHost } from '@/components/perf/PerfHudHost';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { registerRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { RuntimeAPIProvider } from '@/contexts/RuntimeAPIProvider';
import { useMiniChatKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts';
import { MotionPauseEffect } from '@/hooks/useMotionPaused';
import { WindowTitleEffect } from '@/hooks/useWindowTitle';
import type { RuntimeAPIs } from '@/lib/api/types';
import { useConfigStore } from '@/stores/useConfigStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { PiSessionProvider } from '@/sync/pi-session-context';
import { focusPreferenceForDirectory } from '@/sync/pi-session-focus-preference';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { ConfigStoreBootstrap, SyncRuntimeEffects } from './AppEffects';
import { useAppFontEffects } from './useAppFontEffects';

const SPLASH_READY_MS = 100;
const SPLASH_GRACE_MS = 1_500;
const SPLASH_FADE_MS = 300;

/** What the app was opened for. */
export type ConversationTarget = {
  mode: 'session' | 'draft';
  sessionId: string | null;
  directory: string | null;
  projectId: string | null;
};

/** Keeps a new-session draft open in the target's folder, and the app in the draft's folder. */
const useOpenDraft = ({ mode, directory, projectId }: ConversationTarget): void => {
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

/** Fades out the page's own splash once its content shows, or after a grace time. */
const useDismissSplash = ({ mode, sessionId }: ConversationTarget): void => {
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

const Conversation: React.FC<React.PropsWithChildren<{ target: ConversationTarget }>> = ({ target, children }) => {
  useOpenDraft(target);
  useDismissSplash(target);
  React.useEffect(() => void useConfigStore.getState().initializeApp(), []);
  return children;
};

/** The app around one conversation, without the main window's sidebar and panels: a Mini Chat window, or VS Code. */
export function ConversationApp({ apis, target, children }: React.PropsWithChildren<{
  apis: RuntimeAPIs;
  target: ConversationTarget;
}>) {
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
              <Conversation target={target}>{children}</Conversation>
              <Toaster />
              <PerfHudHost />
            </div>
          </TooltipProvider>
        </RuntimeAPIProvider>
      </PiSessionProvider>
    </ErrorBoundary>
  );
}
