import React from 'react';

import { parseExtensionChatItem } from '@/lib/pi/extension-ui';
import { PI_BASH_CUSTOM_TYPE, type PiBashExecution, type PiBashRecordedDetails } from '@/lib/pi/protocol';
import type { PiExtensionMessageRender } from '@/lib/pi/types';
import { readExtensionNotice } from '../lib/turns/applyExtensionNoticeOverlay';
import type { ChatMessageEntry } from '../lib/turns/types';
import { BashExecutionRow } from '../message/parts/extension/BashExecutionRow';
import { ExtensionMessageCard } from '../message/parts/extension/ExtensionMessageCard';
import { ExtensionNoteRow } from '../message/parts/extension/ExtensionNoteRow';
import { ExtensionNoticeRow } from '../message/parts/extension/ExtensionNoticeRow';
import { areMessagesEqual } from '../message/renderCompare';

const ExtensionContent: React.FC<{ message: ChatMessageEntry }> = ({ message }) => {
  const messageId = message.info.id;
  const { sessionID: sessionId, customType, data, details, text, render, bashExecution } = message.info as {
    sessionID?: string;
    customType?: string;
    data?: unknown;
    details?: unknown;
    text?: string;
    render?: PiExtensionMessageRender;
    bashExecution?: PiBashExecution;
  };

  // Live notices (`ctx.ui.notify`) come first: their reserved custom type
  // never carries card descriptors or JSON details.
  const notice = readExtensionNotice(message);
  if (notice) return <ExtensionNoticeRow messageId={messageId} level={notice.level} message={notice.text} />;

  // The person's own shell command (`!cmd`): running now, or the recorded
  // entry that replaces it.
  if (customType === PI_BASH_CUSTOM_TYPE) {
    const recorded = details as PiBashRecordedDetails | undefined;
    const state = bashExecution
      ? { kind: 'live' as const, execution: bashExecution }
      : typeof recorded?.command === 'string' && typeof recorded.output === 'string'
        ? { kind: 'recorded' as const, details: recorded }
        : null;
    if (state) return <BashExecutionRow messageId={messageId} sessionId={sessionId} state={state} />;
  }

  const content = { messageId, customType, text, data, details };
  return parseExtensionChatItem({ customType, data, details, text }).kind === 'ui'
    ? <ExtensionMessageCard sessionId={sessionId} {...content} />
    : <ExtensionNoteRow render={render} {...content} />;
};

/** Something an extension or the person's own shell command put in the chat. */
export const ExtensionRow = React.memo(({ message }: { message: ChatMessageEntry }) => (
  <div className="chat-message-column">
    <ExtensionContent message={message} />
  </div>
), (previous, next) => areMessagesEqual(previous.message, next.message));

ExtensionRow.displayName = 'ExtensionRow';
