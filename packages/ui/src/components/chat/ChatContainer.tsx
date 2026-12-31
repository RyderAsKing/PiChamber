import React from 'react';

import { useMobileConnectionUncertain } from '@/apps/mobile/mobileRecoveryStatus';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { PiChamberLogo } from '@/components/ui/PiChamberLogo';
import { useChatAutoFollow } from '@/hooks/useChatAutoFollow';
import { useReloadWhenSandboxChanges } from '@/hooks/useReloadWhenSandboxChanges';
import { useDeviceInfo } from '@/lib/device';
import { sandboxReasonText } from '@/lib/pi/sandboxText';
import { parseRoute } from '@/lib/router';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';
import { showSession } from '@/sync/session-actions';
import { createFirstVisibleSessionPerformanceTracker } from '@/sync/session-load-performance';
import { useSessionUIStore } from '@/sync/session-ui-store';
import {
  usePiConnectionState,
  useSessionAwaitingPromptEcho,
  useSessionCompaction,
  useSessionExtensionNotices,
  useSessionHasLiveBashExecution,
  useSessionMessageLoadState,
  useSessionMessageRecords,
  useSessionRenderable,
  useSessionRunningCommand,
  useSessionStatus,
  useSessionStreamingMessageId,
} from '@/sync/sync-context';
import { ChatInput } from './ChatInput';
import { ChatPreviewProvider } from './ChatPreviewProvider';
import { useIsMiniChat } from './chatSurfaceContext';
import { ChatViewport } from './ChatViewport';
import { useCentredComposer, useDockedComposer } from './composerGlide';
import ScrollToBottomButton from './components/ScrollToBottomButton';
import { ComposerCommandTriggers } from './composer/ui/ComposerCommandTriggers';
import { DraftWallpaper, SessionWallpaper } from './DraftWallpaper';
import { DraftHeading, DraftWelcome } from './DraftWelcome';
import { ExtensionSurfaceOverlays } from './extension/custom/ExtensionOverlays';
import { ExtensionSurfaceComposer } from './extension/custom/ExtensionSurfaces';
import { useExtensionOverlayDims } from './extension/custom/useOverlayDims';
import { ExtensionPromptDock } from './ExtensionPromptDock';
import { useChatTimeline } from './hooks/useChatTimeline';
import { useLoadOlderHistory } from './hooks/useLoadOlderHistory';
import { resolveSessionWorkingPresentation } from './lib/turns/assistantWorkingState';
import { MessageList, type MessageListHandle } from './MessageList';
import { SessionReadOnlyNote } from './SessionReadOnlyNote';
import { TimelineDialog } from './TimelineDialog';

const FADE_IN = 'animate-in fade-in-0 duration-200 motion-reduce:animate-none';
// Most sessions load well within the delay, so the logo shows only for a
// slow one instead of flashing on each open.
const LOGO_DELAY: React.CSSProperties = { animationDelay: '400ms', animationFillMode: 'both' };
const PAGE = 'relative isolate flex h-full min-w-0 flex-1 flex-col bg-background';

/**
 * The composer sits above the timeline (z-10), except while a custom()
 * overlay dims the pane: its z-index would then trap the extension prompt
 * dock under the overlay layer, and the dim covers the timeline anyway.
 */
const layerOf = (overlayDims: boolean) => (overlayDims ? 'relative' : 'relative z-10');

const COULD_NOT_READ = {
  title: 'Session file could not be read',
  text: "PiChamber could not read this session's file on the server. The file was not changed or deleted.",
};
const LOAD_ERRORS: Record<string, { title: string; text: string }> = {
  SESSION_IN_USE: {
    title: 'Session is open elsewhere',
    text: 'Another PiChamber instance is using this session. Close it there, then try again.',
  },
  SANDBOX_UNAVAILABLE: {
    title: 'Sandbox unavailable',
    text: 'This project is sandboxed, so its sessions do not run without the sandbox.',
  },
  MALFORMED_SESSION_JSONL: COULD_NOT_READ,
  SESSION_JSONL_UNREADABLE: COULD_NOT_READ,
};
const LOAD_ERROR = { title: 'Session could not be loaded', text: 'Check the connection and try loading this session again.' };

/** The composer in the middle of an empty page, or at its foot on a phone. */
const ComposerFirst: React.FC<{ children: React.ReactNode; heading?: boolean; overlays?: React.ReactNode; className?: string }> = ({
  children, heading = false, overlays, className = 'relative z-10',
}) => {
  const isMiniChat = useIsMiniChat();
  const isCompact = useDeviceInfo().isMobile || isMiniChat;
  const composerRef = useCentredComposer(!isCompact, useSessionUIStore((state) => !heading && state.sendingNewSessionDraftId !== null));
  return (
    // No transform here: it would hold the composer, which a phone's browser
    // pins to the visible part of the page (see ChatInput), inside this box.
    <div data-composer-bound className={cn(PAGE, FADE_IN)}>
      {/* On phones the composer is an opaque bar along the bottom, so the
          wallpaper fades out above it rather than stopping on a hard line. */}
      <DraftWallpaper fade={isCompact ? 'bottom' : 'none'} />
      {isCompact ? <DraftWelcome /> : null}
      <div ref={composerRef} className={cn('flex min-h-0', className, isCompact ? 'oc-draft-composer shrink-0 bg-background' : 'flex-1 flex-col items-center justify-center pb-[8vh]')}>
        {heading && !isCompact ? <DraftHeading className="mb-7 px-6" /> : null}
        {children}
      </div>
      {overlays}
    </div>
  );
};

const DraftPane: React.FC<{ autoOpenDraft: boolean }> = ({ autoOpenDraft }) => {
  const isOpen = useSessionUIStore((state) => Boolean(state.newSessionDraft?.open));
  const openNewSessionDraft = useSessionUIStore((state) => state.openNewSessionDraft);
  React.useEffect(() => {
    // Not something the user did, so it must not clear the last session that a cold launch opens.
    if (autoOpenDraft && !isOpen && !parseRoute().sessionId) openNewSessionDraft({ automatic: true });
  }, [autoOpenDraft, isOpen, openNewSessionDraft]);

  if (isOpen) {
    return (
      <ComposerFirst heading>
        <div className="flex w-full min-w-0 flex-col gap-2">
          <ExtensionPromptDock sessionId={null} />
          <ChatInput />
        </div>
      </ComposerFirst>
    );
  }
  // The draft opens on the next tick; until then a plain page is better than a flash of the logo.
  if (autoOpenDraft) return <div className={PAGE} />;
  return (
    <div className={cn(PAGE, 'items-center justify-center gap-6')}>
      <PiChamberLogo width={120} height={120} className="opacity-20" />
      <span className="text-muted-foreground">Start a new chat</span>
    </div>
  );
};

/** The foot of a chat with messages. */
const DockedComposer: React.FC<{ sent: boolean; className: string; children: React.ReactNode }> = ({ sent, className, children }) => (
  <div ref={useDockedComposer(sent)} className={cn(className, 'flex shrink-0 flex-col gap-2 bg-background')}>{children}</div>
);

/** What a session shows until its messages are there. The composer stays put, as it was on the screen before. */
const LoadingPane: React.FC<{ sessionId: string; isActive: boolean }> = ({ sessionId, isActive }) => {
  const { status, errorCode, errorReason } = useSessionMessageLoadState(sessionId);
  // A session its sandbox kept from loading is tried again when the sandbox changes.
  useReloadWhenSandboxChanges(isActive ? sessionId : null, errorCode === 'SANDBOX_UNAVAILABLE');
  const { title, text } = LOAD_ERRORS[errorCode ?? ''] ?? LOAD_ERROR;
  return (
    <div data-composer-bound className={PAGE}>
      <div className="flex min-h-0 flex-1 items-center justify-center px-6">
        {status === 'error' ? (
          <div className={cn('max-w-sm text-center', FADE_IN)}>
            <div className="mx-auto mb-3 flex size-9 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--status-error)_10%,transparent)] text-[var(--status-error)]">
              <Icon name="error-warning" className="size-4" />
            </div>
            <p className="typography-ui-label font-medium text-foreground">{title}</p>
            <p className="typography-meta mt-1 text-pretty text-muted-foreground">
              {text}{errorCode === 'SANDBOX_UNAVAILABLE' ? ` ${sandboxReasonText(errorReason ?? undefined)}` : null}
            </p>
            <Button variant="outline" size="sm" className="mt-4" onClick={() => { if (isActive) void showSession(sessionId); }}>
              Try again
            </Button>
          </div>
        ) : (
          <div className={FADE_IN} style={LOGO_DELAY}><PiChamberLogo width={120} height={120} isAnimated /></div>
        )}
      </div>
      <div className="relative z-10 shrink-0 bg-background"><ChatInput /></div>
    </div>
  );
};

/** What the session is doing, as far as the connection can say. */
const useActivity = (sessionId: string, messages: ReturnType<typeof useSessionMessageRecords>) => {
  const connection = usePiConnectionState();
  // Coming back to the phone app keeps the connection "ready" while it checks
  // whether the stream still lives; what is on screen was last seen, not known.
  const transportUncertain = useMobileConnectionUncertain();
  const streamedId = useSessionStreamingMessageId(sessionId);
  const { type } = useSessionStatus(sessionId);
  // A command of an extension keeps the session busy so that messages wait,
  // but nothing is thinking: Pi shows no loader for it.
  const isCommand = useSessionRunningCommand(sessionId) !== null;
  const awaitingPromptEcho = useSessionAwaitingPromptEcho(sessionId);
  const last = messages.at(-1)?.info;
  const { isWorking, isAwaitingRecovery } = resolveSessionWorkingPresentation({
    connection,
    transportUncertain,
    authoritativeWorking: (type === 'busy' && !isCommand) || type === 'retry',
    hasPendingAssistant: last?.role === 'assistant' && last.time?.completed === undefined && last.finish !== 'stop' && last.finish !== 'error',
    hasRetainedStream: Boolean(streamedId),
  });
  const streamingMessageId = connection === 'ready' && !transportUncertain ? streamedId : null;
  return React.useMemo(
    () => ({ isWorking, isAwaitingRecovery, awaitingPromptEcho, streamingMessageId }),
    [awaitingPromptEcho, isAwaitingRecovery, isWorking, streamingMessageId],
  );
};

const SessionPane: React.FC<{ sessionId: string; isActive: boolean }> = ({ sessionId, isActive }) => {
  const sessionKey = JSON.stringify([getRuntimeKey(), sessionId]);
  const messages = useSessionMessageRecords(sessionId);
  const notices = useSessionExtensionNotices(sessionId);
  const isRenderable = useSessionRenderable(sessionId);
  const activity = useActivity(sessionId, messages);
  // A shell command (`!cmd`) writes its output while the session is idle.
  const isBusy = useSessionHasLiveBashExecution(sessionId) || activity.isWorking;
  const status = useSessionStatus(sessionId);
  const retryMessage = status.type === 'retry' ? String(status.message ?? '').trim() || 'Quota limit reached. Retrying automatically.' : null;
  const retry = React.useMemo(() => (retryMessage ? { message: retryMessage } : null), [retryMessage]);
  const compaction = useSessionCompaction(sessionId);
  const overlayDims = useExtensionOverlayDims(sessionId);
  const { isMobile } = useDeviceInfo();

  const follow = useChatAutoFollow({
    isActive,
    sessionKey,
    messageCount: messages.length,
    latestTailEntryId: notices.at(-1)?.id,
    isWorking: isBusy,
    isMobile,
  });
  const { container, goToEnd, isPinned, release, scrollRef } = follow;
  const listRef = React.useRef<MessageListHandle>(null);
  const { turnIds, activeTurnId, scrollToTurn } = useChatTimeline({ messages, container, isPinned, release, listRef });
  const goToPrompt = React.useCallback((turnId: string) => { scrollToTurn(turnId, 'smooth'); }, [scrollToTurn]);
  // Scrolling up loads older messages by itself (MessageList); the prompt
  // rail and the timeline dialog ask for them here.
  const olderHistory = useLoadOlderHistory(sessionId);
  const isTimelineOpen = useUIStore((state) => state.isTimelineDialogOpen);

  React.useEffect(() => {
    if (isActive && !isRenderable) void showSession(sessionId);
  }, [isActive, isRenderable, sessionId]);
  const [firstVisible] = React.useState(createFirstVisibleSessionPerformanceTracker);
  React.useEffect(() => {
    if (isActive && isRenderable && messages.length > 0) return firstVisible.schedule(sessionKey, messages.length);
  }, [firstVisible, isActive, isRenderable, messages.length, sessionKey]);

  if (!isRenderable) return <LoadingPane sessionId={sessionId} isActive={isActive} />;

  const composer = (
    <>
      <ExtensionPromptDock sessionId={sessionId} />
      <SessionReadOnlyNote sessionId={sessionId} />
      <ExtensionSurfaceComposer sessionId={sessionId}>
        <ChatInput scrollToBottom={goToEnd} showExtensionStatus />
      </ExtensionSurfaceComposer>
    </>
  );
  const overlays = <ExtensionSurfaceOverlays sessionId={sessionId} />;

  // An extension command can set up a session without a message. It still has
  // everything of an open one, on the page of a new one.
  if (messages.length === 0 && notices.length === 0 && !isBusy && !activity.isAwaitingRecovery) {
    return (
      <ComposerFirst className={layerOf(overlayDims)} overlays={overlays}>
        <div className="flex w-full min-w-0 flex-col gap-2">{composer}</div>
      </ComposerFirst>
    );
  }

  return (
    // The transcript fades in on its own once drawn (ChatViewport); the root
    // does not, so the composer never blanks out on the way in.
    <div data-composer-bound className={PAGE}>
      <SessionWallpaper />
      <ChatViewport
        scrollRef={scrollRef}
        messages={messages}
        activity={activity}
        isMobile={isMobile}
        isFollowingWork={isPinned && isBusy}
        onContentChange={follow.contentChanged}
        onCloseAbove={follow.closeAbove}
        turnIds={turnIds}
        activeTurnId={activeTurnId}
        onSelectTurn={goToPrompt}
        olderHistory={olderHistory}
      >
        <MessageList
          key={sessionKey}
          ref={listRef}
          sessionId={sessionId}
          messages={messages}
          activity={activity}
          retry={retry}
          compaction={compaction}
          container={container}
        />
      </ChatViewport>
      <DockedComposer sent={isBusy || activity.awaitingPromptEcho} className={layerOf(overlayDims)}>
        {messages.length > 0 ? <ScrollToBottomButton visible={follow.showScrollButton} onClick={goToEnd} /> : null}
        <ComposerCommandTriggers sessionId={sessionId} />
        {composer}
      </DockedComposer>
      {overlays}
      {isTimelineOpen ? <TimelineDialog sessionId={sessionId} messages={messages} olderHistory={olderHistory} onGoTo={scrollToTurn} /> : null}
    </div>
  );
};

/** The chat of the open session, or a new session's page. Nothing on it is carried over from one session to the next. */
export const ChatContainer: React.FC<{ active?: boolean; autoOpenDraft?: boolean }> = ({ active = true, autoOpenDraft = true }) => {
  const sessionId = useSessionUIStore((state) => state.currentSessionId);
  return (
    <ChatPreviewProvider key={sessionId}>
      {sessionId ? <SessionPane sessionId={sessionId} isActive={active} /> : <DraftPane autoOpenDraft={autoOpenDraft} />}
    </ChatPreviewProvider>
  );
};
