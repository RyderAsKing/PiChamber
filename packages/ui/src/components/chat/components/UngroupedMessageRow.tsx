import React from 'react';

import type { ContentChangeReason } from '@/hooks/useChatAutoFollow';
import type { ChatMessageEntry } from '../lib/turns/types';
import type { StreamPhase } from '../message/types';
import { MessageRow } from './MessageRow';

export interface UngroupedMessageRowProps {
  message: ChatMessageEntry;
  previousMessage?: ChatMessageEntry;
  nextMessage?: ChatMessageEntry;
  onMessageContentChange: (reason?: ContentChangeReason) => void;
  shouldAnimateUserMessage: (message: ChatMessageEntry) => boolean;
  onUserAnimationConsumed: (messageId: string) => void;
  activeStreamingMessageId?: string | null;
  activeStreamingPhase?: StreamPhase | null;
}

export const UngroupedMessageRow = React.memo(
  ({
    message,
    previousMessage,
    nextMessage,
    onMessageContentChange,
    shouldAnimateUserMessage,
    onUserAnimationConsumed,
    activeStreamingMessageId,
    activeStreamingPhase,
  }: UngroupedMessageRowProps) => {
    return (
      <MessageRow
        message={message}
        previousMessage={previousMessage}
        nextMessage={nextMessage}
        isInActiveTurn={
          Boolean(activeStreamingMessageId) && message.info.id === activeStreamingMessageId
        }
        activeStreamingPhase={
          message.info.id === activeStreamingMessageId ? activeStreamingPhase : null
        }
        animateUserOnMount={shouldAnimateUserMessage(message)}
        onUserAnimationConsumed={onUserAnimationConsumed}
        onContentChange={onMessageContentChange}
      />
    );
  },
);

UngroupedMessageRow.displayName = 'UngroupedMessageRow';
