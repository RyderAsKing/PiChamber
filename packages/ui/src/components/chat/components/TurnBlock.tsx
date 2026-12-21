import React from 'react';

import type { AnimationHandlers, ContentChangeReason } from '@/hooks/useChatAutoFollow';
import {
  isTurnAssistantWorking,
  resolveTurnStreamingAssistantId,
  shouldShowTurnWorkingStatus,
} from '../lib/turns/assistantWorkingState';
import type { ChatMessageEntry, TurnGroupingContext, TurnRecord } from '../lib/turns/types';
import type { StreamPhase } from '../message/types';
import {
  isSessionRetryMessage,
  turnContainsMessageId,
} from '../lib/messageListHelpers';
import TurnItem from './TurnItem';
import { useTurnArtifacts } from './useTurnArtifacts';
import { MessageRow } from './MessageRow';

export interface TurnBlockProps {
  turn: TurnRecord;
  isLastTurn: boolean;
  nextEntryFirstMessage?: ChatMessageEntry;
  /** Live session activity keeps a latest turn visible before its first assistant record arrives. */
  sessionIsWorking: boolean;
  /**
   * True while a plain prompt send still waits for the server to echo its
   * user message. Suppresses the last-turn working fallback so the previous
   * settled turn does not flash live status before the new turn appears.
   */
  awaitingPromptEcho?: boolean;
  /** The session was last seen working while the transport is unverified. */
  sessionAwaitingRecovery?: boolean;
  onMessageContentChange: (reason?: ContentChangeReason) => void;
  getAnimationHandlers: (messageId: string) => AnimationHandlers;
  scrollToBottom?: () => void;
  shouldAnimateUserMessage: (message: ChatMessageEntry) => boolean;
  onUserAnimationConsumed: (messageId: string) => void;
  activeStreamingMessageId?: string | null;
  activeStreamingPhase?: StreamPhase | null;
}

export const TurnBlock = React.memo(
  ({
    turn,
    isLastTurn,
    nextEntryFirstMessage,
    sessionIsWorking,
    sessionAwaitingRecovery = false,
    awaitingPromptEcho = false,
    onMessageContentChange,
    getAnimationHandlers,
    scrollToBottom,
    shouldAnimateUserMessage,
    onUserAnimationConsumed,
    activeStreamingMessageId,
    activeStreamingPhase,
  }: TurnBlockProps) => {
    const streamingAssistantMessageId = React.useMemo(
      () =>
        resolveTurnStreamingAssistantId({
          activeStreamingMessageId,
          assistantMessages: turn.assistantMessages,
        }),
      [activeStreamingMessageId, turn.assistantMessages],
    );

    const turnOwnsAuthoritativeStream = turnContainsMessageId(turn, activeStreamingMessageId);
    // Only the latest turn can be the one an outage interrupted. Its last
    // assistant keeps completion chrome hidden until authoritative state
    // returns; settled history keeps its footers.
    const turnAwaitingRecovery = isLastTurn && sessionAwaitingRecovery;

    // With artifacts, the text between tool calls already sits outside the
    // rail beside them (TurnPluginArtifacts), so Show all agent responses
    // adds no second copy to the body.
    const artifacts = useTurnArtifacts(turn);
    const revealedPartIds = artifacts.length > 0 ? undefined : turn.revealedPartIds;

    const activityPartsByMessageId = React.useMemo(() => {
      const byMessageId = new Map<string, TurnRecord['activityParts']>();
      for (const activity of turn.activityParts) {
        const messageParts = byMessageId.get(activity.messageId);
        if (messageParts) messageParts.push(activity);
        else byMessageId.set(activity.messageId, [activity]);
      }
      return byMessageId;
    }, [turn.activityParts]);

    const { variant } = turn.userMessage.info;
    const userMessageVariant = typeof variant === 'string' && variant.trim() ? variant : undefined;

    const renderMessage = React.useCallback(
      (message: ChatMessageEntry) => {
        const isAssistantMessage = message.info.role === 'assistant';
        const isLastAssistant = message === turn.assistantMessages.at(-1);
        const previousMessage = message === turn.assistantMessages[0] ? turn.userMessage : undefined;
        const nextMessage = isLastAssistant ? nextEntryFirstMessage : undefined;

        const turnGroupingContext = isAssistantMessage
          ? ({
              isLastAssistantInTurn: isLastAssistant,
              isWorking: isTurnAssistantWorking({
                messageId: message.info.id,
                activeStreamingMessageId,
                isRetrying: isSessionRetryMessage(message),
                isAwaitingRecovery: turnAwaitingRecovery && isLastAssistant,
              }),
              activityParts: activityPartsByMessageId.get(message.info.id) ?? [],
              revealedPartIds,
              userMessageVariant,
            } satisfies TurnGroupingContext)
          : undefined;

        return (
          <MessageRow
            key={message.info.id}
            message={message}
            previousMessage={previousMessage}
            nextMessage={nextMessage}
            turnGroupingContext={turnGroupingContext}
            isInActiveTurn={
              Boolean(streamingAssistantMessageId) &&
              message.info.id === streamingAssistantMessageId
            }
            activeStreamingPhase={
              message.info.id === streamingAssistantMessageId ? activeStreamingPhase : null
            }
            animateUserOnMount={shouldAnimateUserMessage(message)}
            onUserAnimationConsumed={onUserAnimationConsumed}
            onContentChange={onMessageContentChange}
            animationHandlers={getAnimationHandlers(message.info.id)}
            scrollToBottom={scrollToBottom}
          />
        );
      },
      [
        getAnimationHandlers,
        nextEntryFirstMessage,
        turn.assistantMessages,
        onMessageContentChange,
        scrollToBottom,
        turn.userMessage,
        revealedPartIds,
        userMessageVariant,
        streamingAssistantMessageId,
        activeStreamingMessageId,
        activeStreamingPhase,
        activityPartsByMessageId,
        turnAwaitingRecovery,
        shouldAnimateUserMessage,
        onUserAnimationConsumed,
      ],
    );

    // Only the authoritative live message keeps a large turn fully mounted.
    // Catalog busy and incomplete historical timestamps must not make settled
    // sessions pay the full remount cost on every navigation.
    const deferEarlierAssistantMessages = !turnContainsMessageId(turn, activeStreamingMessageId);
    const showWorkingStatus = shouldShowTurnWorkingStatus({
      isLastTurn,
      sessionIsWorking,
      turnIsInActiveStream: turn.isStreaming && turnOwnsAuthoritativeStream,
      activeStreamingMessageId,
      isSteering: turn.isSteering,
      awaitingPromptEcho,
    });

    return (
      <TurnItem
        turn={turn}
        renderMessage={renderMessage}
        deferEarlierAssistantMessages={deferEarlierAssistantMessages}
        showWorkingStatus={showWorkingStatus}
        isAwaitingRecovery={turnAwaitingRecovery && !showWorkingStatus}
        activeStreamingMessageId={activeStreamingMessageId}
        activeStreamingPhase={activeStreamingPhase}
        onActivityContentChange={onMessageContentChange}
        artifacts={artifacts}
        revealedPartIds={revealedPartIds}
      />
    );
  },
);

TurnBlock.displayName = 'TurnBlock';
