import React from 'react';
import type { Part, TextPart } from '@/lib/chat/types';
import { Icon } from '@/components/icon/Icon';
import { copyTextToClipboard } from '@/lib/clipboard';
import { useDeviceInfo } from '@/lib/device';
import { messageText } from '@/lib/messages/messageText';
import { finishUserSendAnimation, hasUserSendAnimation } from '@/lib/userSendAnimation';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';
import type { ChatMessageEntry } from '../lib/turns/types';
import { MessageActions } from './MessageActions';
import UserTextPart from './parts/UserTextPart';
import { areMessagesEqual } from './renderCompare';
import { formatTimestampForDisplay } from './timeFormat';
import { UserMessageAttachments, type MessageFilePart } from './UserMessageAttachments';

const isAttachment = (part: Part): part is MessageFilePart => part.type === 'file'
  && Boolean((part as MessageFilePart).filename || (part as MessageFilePart).mime || (part as MessageFilePart).url);

const BUBBLE_STYLE = {
  backgroundColor: 'var(--chat-user-message-bg)',
  borderRadius: 'var(--radius-xl)',
  borderBottomRightRadius: 'var(--radius-sm)',
};

/** The user's message: its text in a bubble, its files and actions in a row under it. */
export const UserMessage = React.memo(({ message: { info, parts } }: { message: ChatMessageEntry }) => {
  const { isMobile, isTablet, hasTouchInput } = useDeviceInfo();
  const timeFormatPreference = useUIStore((state) => state.timeFormatPreference);
  // Decided once, so a later render cannot take the entrance away halfway.
  const [animate] = React.useState(() => hasUserSendAnimation(info.id));
  React.useEffect(() => finishUserSendAnimation(info.id), [info.id]);

  const texts = parts.filter((part): part is TextPart => part.type === 'text' && Boolean((part as TextPart).text?.trim()));
  const attachments = parts.filter(isAttachment);
  const text = messageText(parts);
  const created = info.time?.created;
  const timestamp = created ? formatTimestampForDisplay(created, timeFormatPreference) : '';
  const alwaysShowActions = isMobile || isTablet;

  return (
    <div className={cn('group w-full', isMobile ? 'pt-2' : 'pb-2 pt-4')} id={`message-${info.id}`} data-message-id={info.id}>
      <div className="chat-message-column">
        <div
          className={cn(
            'relative flex w-full justify-end',
            !isMobile && 'group/user-shell',
            animate && 'animate-in fade-in-0 slide-in-from-bottom-2 duration-300 motion-reduce:animate-none',
          )}
        >
          {/* A column aligned to the end, so the bubble fits its own text
              rather than stretching to the action row under it. */}
          <div className="flex max-w-[85%] flex-col items-end">
            {texts.length > 0 ? (
              <div
                style={BUBBLE_STYLE}
                className={cn('max-w-full border border-primary/5 shadow-none', isMobile ? 'px-3 py-2' : 'px-5 pb-4 pt-3')}
              >
                <div className="w-full overflow-hidden text-base leading-relaxed text-foreground [contain:layout]">
                  {texts.map((part) => <UserTextPart key={part.id} part={part} />)}
                </div>
              </div>
            ) : null}
            <div className={cn('flex items-start justify-end', alwaysShowActions ? 'min-h-11' : 'min-h-8 pt-2')}>
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <div
                  className={cn(
                    'flex items-center justify-start gap-1.5',
                    !alwaysShowActions && 'pointer-events-none opacity-0 transition-opacity duration-150 focus-within:pointer-events-auto focus-within:opacity-100 group-hover/user-shell:pointer-events-auto group-hover/user-shell:opacity-100',
                  )}
                >
                  {timestamp ? (
                    <span
                      className="mr-1 flex items-center gap-1 typography-meta tabular-nums text-subtle-foreground"
                      aria-label={`Message time: ${timestamp}`}
                    >
                      <Icon name="time" className="size-3" />
                      <span>{timestamp}</span>
                    </span>
                  ) : null}
                  <MessageActions
                    sessionId={info.sessionID}
                    messageId={info.id}
                    isTouch={hasTouchInput}
                    showRevert
                    copyLabel="Copy message"
                    onCopy={text ? async () => (await copyTextToClipboard(text)).ok : undefined}
                  />
                </div>
                {attachments.length > 0 ? <UserMessageAttachments files={attachments} /> : null}
              </div>
            </div>
      </div>
    </div>
      </div>
    </div>
  );
}, (previous, next) => areMessagesEqual(previous.message, next.message));

UserMessage.displayName = 'UserMessage';
