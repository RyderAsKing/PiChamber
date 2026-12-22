import React from 'react';

import type { ChatMessageEntry } from '../lib/turns/types';
import type { MessageListHandle } from '../MessageList';
import {
  buildTurnWindowModel,
  canReuseTurnWindowModel,
  type TurnWindowModel,
} from '../lib/turns/windowTurns';
import {
  rememberTurnModel,
  SCROLL_PIN_TIMEOUT_MS,
  turnModelCache,
  type PendingScrollRequest,
  type TimelineIdentityToken,
} from './timelineScrollHelpers';

interface UseChatTimelineControllerOptions {
  sessionId: string | null;
  sessionKey: string | null;
  messages: ChatMessageEntry[];
  messageListRef: React.RefObject<MessageListHandle | null>;
  goToBottom: (mode?: 'instant' | 'smooth') => void;
  releaseAutoFollow: () => void;
  isPinned: boolean;
  showScrollButton: boolean;
}

interface UseChatTimelineControllerResult {
  turnIds: string[];
  renderedMessages: ChatMessageEntry[];
  pendingRevealWork: boolean;
  activeTurnId: string | null;
  showScrollToBottom: boolean;
  resumeToBottomInstant: () => Promise<void>;
  scrollToTurn: (turnId: string, options?: { behavior?: ScrollBehavior }) => Promise<boolean>;
  scrollToMessage: (messageId: string, options?: { behavior?: ScrollBehavior }) => Promise<boolean>;
  handleActiveTurnChange: (turnId: string | null) => void;
}

export const useChatTimelineController = ({
  sessionId,
  sessionKey,
  messages,
  messageListRef,
  goToBottom,
  releaseAutoFollow,
  isPinned,
  showScrollButton,
}: UseChatTimelineControllerOptions): UseChatTimelineControllerResult => {
  const previousTurnWindowModelRef = React.useRef<TurnWindowModel | null>(null);
  const previousMessagesRef = React.useRef<ChatMessageEntry[] | null>(null);
  const previousTurnWindowKeyRef = React.useRef<string | null>(null);
  const turnWindowModel = React.useMemo(() => {
    const key = sessionKey ?? '';
    if (previousTurnWindowKeyRef.current !== sessionKey) {
      previousTurnWindowKeyRef.current = sessionKey;
      previousTurnWindowModelRef.current = null;
      previousMessagesRef.current = null;
    }
    const cached = key ? turnModelCache.get(key) : undefined;
    if (cached && cached.messages === messages) {
      rememberTurnModel(key, cached);
      previousTurnWindowModelRef.current = cached.model;
      previousMessagesRef.current = messages;
      return cached.model;
    }

    const previousModel = previousTurnWindowModelRef.current;
    const nextModel = previousModel && canReuseTurnWindowModel(previousMessagesRef.current ?? [], messages)
      ? previousModel
      : buildTurnWindowModel(messages);
    previousTurnWindowModelRef.current = nextModel;
    previousMessagesRef.current = messages;

    if (key && messages.length > 0) {
      rememberTurnModel(key, { messages, model: nextModel });
    }

    return nextModel;
  }, [messages, sessionKey]);

  const [pendingRevealWork, setPendingRevealWork] = React.useState(false);
  const [activeTurnId, setActiveTurnId] = React.useState<string | null>(null);

  const turnModelRef = React.useRef(turnWindowModel);
  const isPinnedRef = React.useRef(isPinned);
  const sessionIdRef = React.useRef<string | null>(sessionId);
  const timelineIdentityRef = React.useRef<TimelineIdentityToken>({ key: sessionKey });
  if (timelineIdentityRef.current.key !== sessionKey) {
    timelineIdentityRef.current = { key: sessionKey };
  }
  const initializedSessionKeyRef = React.useRef<string | null>(null);
  const pendingScrollRequestRef = React.useRef<PendingScrollRequest | null>(null);
  const scrollPinRef = React.useRef<{ turnId: string; expiresAt: number } | null>(null);

  turnModelRef.current = turnWindowModel;
  isPinnedRef.current = isPinned;
  sessionIdRef.current = sessionId;

  React.useLayoutEffect(() => {
    if (initializedSessionKeyRef.current === sessionKey) {
      return;
    }
    initializedSessionKeyRef.current = sessionKey;
    const pendingScroll = pendingScrollRequestRef.current;
    if (pendingScroll && pendingScroll.identity !== timelineIdentityRef.current) {
      pendingScrollRequestRef.current = null;
      pendingScroll.resolve(false);
    }
    setPendingRevealWork(false);
    scrollPinRef.current = null;
    setActiveTurnId(null);
  }, [sessionKey]);

  React.useLayoutEffect(() => {
    if (!isPinned) {
      return;
    }
    const latestTurnId = turnWindowModel.turnIds[turnWindowModel.turnIds.length - 1];
    if (!latestTurnId) {
      return;
    }
    setActiveTurnId((current) => current === latestTurnId ? current : latestTurnId);
  }, [isPinned, turnWindowModel.turnIds]);

  const resolvePendingScrollRequest = React.useCallback((value: boolean) => {
    const pending = pendingScrollRequestRef.current;
    if (!pending) {
      return;
    }
    pendingScrollRequestRef.current = null;
    pending.resolve(value);
  }, []);

  const attemptPendingScrollRequest = React.useCallback(() => {
    const pending = pendingScrollRequestRef.current;
    if (!pending) {
      return;
    }

    if (pending.identity !== timelineIdentityRef.current) {
      resolvePendingScrollRequest(false);
      return;
    }

    const didScroll = pending.kind === 'turn'
      ? (messageListRef.current?.scrollToTurnId(pending.id, { behavior: pending.behavior }) ?? false)
      : (messageListRef.current?.scrollToMessageId(pending.id, { behavior: pending.behavior }) ?? false);

    if (didScroll) {
      if (pending.turnId) {
        scrollPinRef.current = {
          turnId: pending.turnId,
          expiresAt: Date.now() + SCROLL_PIN_TIMEOUT_MS,
        };
        setActiveTurnId(pending.turnId);
      }
      resolvePendingScrollRequest(true);
      return;
    }

    const targetIndex = pending.kind === 'turn'
      ? turnModelRef.current.turnIndexById.get(pending.id)
      : turnModelRef.current.messageToTurnIndex.get(pending.id);

    if (typeof targetIndex === 'number') {
      resolvePendingScrollRequest(false);
    }
  }, [messageListRef, resolvePendingScrollRequest]);

  React.useEffect(() => () => resolvePendingScrollRequest(false), [resolvePendingScrollRequest]);

  React.useLayoutEffect(() => {
    attemptPendingScrollRequest();
  }, [attemptPendingScrollRequest, messages]);

  // Older messages added above move the end of a chat that is being followed.
  // Anywhere else the history list keeps the reader's place itself.
  const edgesRef = React.useRef<{ key: string | null; oldest?: string; newest?: string }>({ key: null });
  React.useLayoutEffect(() => {
    const previous = edgesRef.current;
    const oldest = messages[0]?.info.id;
    const newest = messages[messages.length - 1]?.info.id;
    edgesRef.current = { key: sessionKey, oldest, newest };
    const prepended = previous.key === sessionKey && previous.oldest !== undefined
      && previous.oldest !== oldest && previous.newest === newest;
    if (prepended && isPinnedRef.current) goToBottom('instant');
  }, [goToBottom, messages, sessionKey]);

  const scrollToTurn = React.useCallback(async (
    turnId: string,
    options?: { behavior?: ScrollBehavior },
  ): Promise<boolean> => {
    if (!turnId || !sessionIdRef.current || !timelineIdentityRef.current.key) {
      return false;
    }

    const targetIdentity = timelineIdentityRef.current;
    releaseAutoFollow();
    setPendingRevealWork(true);

    try {
      if (timelineIdentityRef.current !== targetIdentity) {
        return false;
      }

      const turnIndex = turnModelRef.current.turnIndexById.get(turnId);
      if (typeof turnIndex !== 'number') {
        return false;
      }

      const result = await new Promise<boolean>((resolve) => {
        pendingScrollRequestRef.current = {
          identity: targetIdentity,
          kind: 'turn',
          id: turnId,
          behavior: options?.behavior ?? 'auto',
          turnId,
          resolve,
        };
        attemptPendingScrollRequest();
      });

      return result;
    } finally {
      if (timelineIdentityRef.current === targetIdentity) {
        setPendingRevealWork(false);
      }
    }
  }, [attemptPendingScrollRequest, releaseAutoFollow]);

  const scrollToMessage = React.useCallback(async (
    messageId: string,
    options?: { behavior?: ScrollBehavior },
  ): Promise<boolean> => {
    if (!messageId || !sessionIdRef.current || !timelineIdentityRef.current.key) {
      return false;
    }

    const targetIdentity = timelineIdentityRef.current;
    releaseAutoFollow();
    setPendingRevealWork(true);

    try {
      if (timelineIdentityRef.current !== targetIdentity) {
        return false;
      }

      const turnIndex = turnModelRef.current.messageToTurnIndex.get(messageId);

      if (typeof turnIndex !== 'number') {
        return false;
      }

      const result = await new Promise<boolean>((resolve) => {
        pendingScrollRequestRef.current = {
          identity: targetIdentity,
          kind: 'message',
          id: messageId,
          behavior: options?.behavior ?? 'auto',
          turnId: turnModelRef.current.turnIds[turnIndex] ?? null,
          resolve,
        };
        attemptPendingScrollRequest();
      });

      return result;
    } finally {
      if (timelineIdentityRef.current === targetIdentity) {
        setPendingRevealWork(false);
      }
    }
  }, [attemptPendingScrollRequest, releaseAutoFollow]);

  const resumeToBottomInstant = React.useCallback(async () => {
    setPendingRevealWork(false);
    goToBottom('instant');
  }, [goToBottom]);

  const handleActiveTurnChange = React.useCallback((turnId: string | null) => {
    const pin = scrollPinRef.current;
    if (pin) {
      if (turnId !== pin.turnId && Date.now() < pin.expiresAt) {
        return;
      }
      scrollPinRef.current = null;
    }
    setActiveTurnId(turnId);
  }, []);

  return {
    turnIds: turnWindowModel.turnIds,
    renderedMessages: messages,
    pendingRevealWork,
    activeTurnId,
    showScrollToBottom: showScrollButton && !pendingRevealWork,
    resumeToBottomInstant,
    scrollToTurn,
    scrollToMessage,
    handleActiveTurnChange,
  };
};
