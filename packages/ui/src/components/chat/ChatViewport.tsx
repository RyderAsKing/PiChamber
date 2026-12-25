import React from 'react';
import type { Part } from '@/lib/chat/types';
import type { ContentChangeReason } from '@/hooks/useChatAutoFollow';
import { OverlayScrollbar } from '@/components/ui/OverlayScrollbar';
import { ScrollShadow } from '@/components/ui/ScrollShadow';
import { isInteractiveTarget } from './chatContainerNavigation';
import { PromptNavigatorRail } from './components/PromptNavigatorRail';
import { CloseAboveContext, ContentChangeContext } from './contentChangeContext';
import type { ChatMessageEntry, SessionActivity } from './lib/turns/types';
import { StatusRowContainer } from './StatusRowContainer';

const SCROLL_STYLE = {
  overflowAnchor: 'none',
  overscrollBehavior: 'contain',
  // A short top fade: the default 48px washed out the row just below the header.
  '--scroll-shadow-top-size': '16px',
} as const;
const HIDDEN: React.CSSProperties = { opacity: 0 };

/**
 * False for the first two frames after mount, then true. Opening a session
 * renders its whole transcript in one long task; a fade that started with it
 * would be over before the first frame showed, so this one starts after.
 */
const useRevealAfterPaint = (): boolean => {
  const [revealed, setRevealed] = React.useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  React.useEffect(() => {
    if (revealed) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setRevealed(true));
    });
    return () => cancelAnimationFrame(frame);
  }, [revealed]);
  return revealed;
};

/** The scrolling part of an open session, with its scrollbar and the prompt rail. */
export const ChatViewport: React.FC<{
  children: React.ReactNode;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  messages: ChatMessageEntry[];
  activity: SessionActivity;
  isMobile: boolean;
  isFollowingWork: boolean;
  onContentChange: (reason?: ContentChangeReason) => void;
  onCloseAbove: (panelId: string, messageId: string) => boolean;
  turnIds: string[];
  activeTurnId: string | null;
  onSelectTurn: (turnId: string) => void;
  olderHistory: { available: boolean; loading: boolean; load: () => void };
}> = ({ children, scrollRef, messages, activity, isMobile, isFollowingWork, onContentChange, onCloseAbove, turnIds, activeTurnId, onSelectTurn, olderHistory }) => {
  const revealed = useRevealAfterPaint();
  // Only prompts with something to show get a mark on the rail.
  const prompts = React.useMemo(
    () => new Map<string, Part[]>(messages.flatMap(({ info, parts }) => (info.role === 'user' && parts.length > 0 ? [[info.id, parts]] : []))),
    [messages],
  );
  const promptIds = React.useMemo(() => [...prompts.keys()], [prompts]);
  // While a prompt without a mark is read, the one before it is marked.
  const activePromptId = activeTurnId === null ? null
    : turnIds.slice(0, turnIds.indexOf(activeTurnId) + 1).reverse().find((id) => prompts.has(id)) ?? null;

  const focusChat = ({ defaultPrevented, target }: React.MouseEvent) => {
    if (defaultPrevented || isInteractiveTarget(target) || window.getSelection()?.type === 'Range') return;
    scrollRef.current?.focus({ preventScroll: true });
  };

  return (
    <div className="relative min-h-0 flex-1">
      <div
        className="absolute inset-0 transition-opacity duration-200 ease-out motion-reduce:transition-none"
        style={revealed ? undefined : HIDDEN}
        data-chat-revealed={revealed}
      >
        <ScrollShadow
          className="absolute inset-0 overflow-y-auto overflow-x-hidden z-0 chat-scroll overlay-scrollbar-target"
          ref={scrollRef}
          style={SCROLL_STYLE}
          observeMutations={false}
          // Shallow, so a half-scrolled command header or exit badge under
          // the session header still reads as live text, not disabled.
          size={24}
          tabIndex={0}
          onClick={focusChat}
          data-scrollbar="chat"
        >
          <div className="relative z-0 min-h-full">
            <ContentChangeContext.Provider value={onContentChange}>
              <CloseAboveContext.Provider value={onCloseAbove}>{children}</CloseAboveContext.Provider>
            </ContentChangeContext.Provider>
            {/* A session can be busy before its first message is there. Later the turn shows this itself. */}
            {turnIds.length === 0 && activity.isWorking ? (
              <div className="mb-3"><StatusRowContainer /></div>
            ) : turnIds.length === 0 && activity.isAwaitingRecovery ? (
              <div className="chat-message-column mb-3">
                <span className="typography-markdown leading-5 text-muted-foreground" role="status" data-turn-reconnecting="true">
                  Reconnecting · last seen working
                </span>
              </div>
            ) : null}
            <div
              className="flex-shrink-0"
              style={{ height: `calc(${isMobile ? '40px' : '10vh'} + var(--oc-safe-area-bottom, 0px))` }}
              aria-hidden="true"
            />
          </div>
        </ScrollShadow>
        <OverlayScrollbar containerRef={scrollRef} suppressVisibility={isFollowingWork} userIntentOnly observeMutations={false} />
        {!isMobile && promptIds.length >= 2 ? (
          <PromptNavigatorRail
            turnIds={promptIds}
            previewsByTurnId={prompts}
            activeTurnId={activePromptId}
            onSelectTurn={onSelectTurn}
            canLoadEarlier={olderHistory.available}
            isLoadingOlder={olderHistory.loading}
            onLoadEarlier={olderHistory.load}
          />
        ) : null}
      </div>
    </div>
  );
};
