import React from 'react';

import { SessionAuthGate } from '@/components/auth/SessionAuthGate';
import { ChatContainer } from '@/components/chat/ChatContainer';
import { focusChatInput } from '@/components/chat/composer/editor/dom';
import { Icon } from '@/components/icon/Icon';
import { HEADER_BUTTON_CLASS } from '@/components/layout/header/headerButton';
import { HeaderSession } from '@/components/layout/header/HeaderSession';
import { useOpenSession } from '@/components/layout/header/useOpenSession';
import { Sidebar } from '@/components/layout/Sidebar';
import { useCloseSurfacesOnNavigation } from '@/components/layout/useCloseSurfacesOnNavigation';
import { SessionSidebar } from '@/components/session/SessionSidebar';
import { Button } from '@/components/ui/button';
import { ContextGauge, ContextUsageDetails } from '@/components/ui/ContextUsageDisplay';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { SettingsView } from '@/components/views/SettingsView';
import { ThemeSystemProvider } from '@/contexts/ThemeSystemContext';
import { useContextUsage } from '@/hooks/useContextUsage';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useSidebarSessionShortcuts } from '@/hooks/useKeyboardShortcuts';
import { useProjectForDirectory } from '@/hooks/useProjectForDirectory';
import type { RuntimeAPIs } from '@/lib/api/types';
import { lazyWithChunkRecovery } from '@/lib/chunkLoadRecovery';
import { useNarrowWindow } from '@/lib/device';
import { refreshDesktopSettings } from '@/lib/persistence';
import { cn } from '@/lib/utils';
import { normalizeContextPanelDirectoryKey, useUIStore } from '@/stores/useUIStore';
import { useInputStore } from '@/sync/input-store';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { ConversationApp } from './ConversationApp';
import { listenToHost, postToHost, vscodeTheme, type MessageFromHost, type VSCodeView } from './vscodeHost';

const ContextPanel = lazyWithChunkRecovery(() => import('@/components/layout/ContextPanel').then((module) => ({ default: module.ContextPanel })));

const ContextUsage: React.FC<{ sessionId: string | null }> = ({ sessionId }) => {
  const usage = useContextUsage(sessionId);
  if (!usage || usage.percentage === null) return null;
  const { percentage } = usage;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div className="flex size-8 shrink-0 items-center justify-center" aria-label="Context usage"><ContextGauge percentage={percentage} /></div>
      </TooltipTrigger>
      <TooltipContent><ContextUsageDetails usage={{ ...usage, percentage }} className="w-48 py-1" /></TooltipContent>
    </Tooltip>
  );
};

/** The sidebar's own strip takes its height from here. */
const HEADER_HEIGHT = { '--oc-header-height': '3rem' } as React.CSSProperties;

/** The main window's sidebar and chat, without what VS Code has itself: files, changes, terminal and browser. */
const ChatView: React.FC<{ directory: string }> = ({ directory }) => {
  const project = useProjectForDirectory(directory);
  useSidebarSessionShortcuts(project?.id);
  const open = useOpenSession();
  const isSidebarOpen = useUIStore((state) => state.isSidebarOpen);
  const setSidebarOpen = useUIStore((state) => state.setSidebarOpen);
  const panelKey = normalizeContextPanelDirectoryKey(useEffectiveDirectory() ?? '');
  // Only what the chat itself opens gets here: sub-agent runs and extension panels.
  const hasPanel = useUIStore((state) => Boolean(state.contextPanelByDirectory[panelKey]?.isOpen));
  const narrow = useNarrowWindow();
  useCloseSurfacesOnNavigation(narrow);
  const draft = useSessionUIStore((state) => state.newSessionDraft);
  // It covers the chat in a narrow side bar, so another session, or the next start, begins without it.
  React.useEffect(() => {
    if (narrow) useUIStore.getState().closeContextPanel(panelKey);
  }, [draft, narrow, open.sessionId, panelKey]);

  return (
    <div className={cn('relative flex h-full overflow-hidden', narrow ? 'bg-background' : 'bg-sidebar')} style={HEADER_HEIGHT}>
      <Sidebar isOpen={isSidebarOpen} onClose={() => setSidebarOpen(false)}>
        <SessionSidebar projectId={project?.id} isVisible={isSidebarOpen} />
      </Sidebar>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 select-none items-center gap-0.5 px-2">
          {isSidebarOpen && !narrow ? null : (
            <button type="button" className={cn(HEADER_BUTTON_CLASS, 'shrink-0')} aria-label="Open sessions" onClick={() => setSidebarOpen(true)}>
              <Icon name="layout-left" className="size-[18px]" />
            </button>
          )}
          <HeaderSession open={open} showPlace={false} />
          <div className="min-w-0 flex-1" />
          <ContextUsage sessionId={open.isDraft ? null : open.sessionId} />
        </header>
        <div className={cn('relative flex min-h-0 flex-1 overflow-hidden', !narrow && 'mb-2 mr-2 rounded-xl border border-border/70 bg-background', !narrow && !isSidebarOpen && 'ml-2')}>
          <main className="min-w-0 flex-1"><ChatContainer /></main>
          {hasPanel ? <React.Suspense fallback={null}><ContextPanel /></React.Suspense> : null}
        </div>
      </div>
    </div>
  );
};

const handleHostMessage = (message: MessageFromHost): void => {
  switch (message.type) {
    case 'newSession':
      useSessionUIStore.getState().openNewSessionDraft();
      return;
    case 'addToChat':
      useInputStore.getState().setPendingInputText(message.text, 'append');
      queueMicrotask(focusChatInput);
      return;
    case 'settingsChanged':
      void refreshDesktopSettings({ isStale: true });
      return;
    case 'showSettingsPage':
      useUIStore.getState().setSettingsPage(message.page);
  }
};

const HostMessages: React.FC = () => {
  React.useEffect(() => {
    const stop = listenToHost(handleHostMessage);
    // The extension holds its messages back until now.
    postToHost({ type: 'ready' });
    return stop;
  }, []);
  return null;
};

/** The chat is a page of its own, and would show a changed setting only once it is used again. */
const SettingsTab: React.FC = () => {
  React.useEffect(() => {
    const tellChat = () => postToHost({ type: 'settingsChanged' });
    window.addEventListener('pichamber:settings-synced', tellChat);
    return () => window.removeEventListener('pichamber:settings-synced', tellChat);
  }, []);
  return <SettingsView isWindowed />;
};

/** The password form keeps its answer in a cookie, which a webview does not send. The extension asks instead. */
const SignedOut: React.FC = () => (
  <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-foreground">
    <p className="typography-ui-label text-balance">This PiChamber server asks for its password.</p>
    <Button size="sm" onClick={() => postToHost({ type: 'reconnect' })}>Sign in</Button>
  </div>
);

/** PiChamber in a VS Code webview: the chat in the side bar, or the settings in an editor tab. */
export const VSCodeApp: React.FC<{ apis: RuntimeAPIs; view: VSCodeView }> = ({ apis, view: { view, directory } }) => {
  const isChat = view === 'chat';
  const [target] = React.useState(() => ({ mode: isChat ? 'draft' as const : 'session' as const, sessionId: null, directory, projectId: null }));
  return (
    <ThemeSystemProvider shownVariant={React.useSyncExternalStore(vscodeTheme.subscribe, vscodeTheme.get)}>
      <SessionAuthGate locked={<SignedOut />}>
        <ConversationApp apis={apis} target={target}>
          <HostMessages />
          {isChat ? <ChatView directory={directory} /> : <SettingsTab />}
        </ConversationApp>
      </SessionAuthGate>
    </ThemeSystemProvider>
  );
};
