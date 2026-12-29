import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { cn } from '@/lib/utils';
import { COMPOSER_PRIMARY_CLASS, composerControlClass } from './footerControls';

export interface ComposerActionButtonsProps {
  isMobile: boolean;
  /** There is something to send, and nothing in the way of sending it. */
  canSend: boolean;
  /** Why the message cannot be sent, where the user can do something about it. */
  disabledReason: string | null;
  /** A turn is running: Stop shows, with a follow-up button beside it once something is written. */
  canAbort: boolean;
  hasContent: boolean;
  /** A new session is being made for the message. */
  isSending: boolean;
  /** The box holds a shell command. */
  isShell: boolean;
  onPrimaryAction: () => void;
  onQueueMessage: () => void;
  onAbort: () => void;
}

/** Send while idle. While a turn runs Stop takes its corner, with the follow-up button beside it once something is written. */
export const ComposerActionButtons = React.memo(function ComposerActionButtons({
  isMobile, canSend, disabledReason, canAbort, hasContent, isSending, isShell, onPrimaryAction, onQueueMessage, onAbort,
}: ComposerActionButtonsProps) {
  const controlClass = composerControlClass(isMobile);
  const ready = canSend && !isSending;
  const label = isSending ? 'Creating session…' : disabledReason ?? (isShell ? 'Run command' : canAbort ? 'Add follow-up' : 'Send message');
  const submitsForm = !isMobile && !canAbort;

  return (
    <>
      {!canAbort || hasContent ? (
        <button
          type={submitsForm ? 'submit' : 'button'}
          disabled={!ready}
          onClick={submitsForm ? undefined : canAbort ? onQueueMessage : onPrimaryAction}
          className={cn(
            controlClass,
            // Ready to send, it fills like the other finishing actions, so
            // a sendable draft is obvious at a glance; otherwise a faint disc.
            ready
              ? COMPOSER_PRIMARY_CLASS
              : 'bg-interactive-active text-subtle-foreground',
            isShell && !isSending && 'w-auto gap-1 px-2.5 typography-ui-label font-medium',
            isSending && 'animate-pulse',
          )}
          aria-label={label}
          title={label}
        >
          {isSending
            ? <WorkingMark className="h-4 w-4" />
            : isShell
              ? <><Icon name="play" className="size-3.5" />Run</>
              : <Icon name="arrow-up" className="size-4" />}
        </button>
      ) : null}
      {canAbort ? (
        <button
          type="button"
          onClick={onAbort}
          className={cn(controlClass, 'bg-interactive-active text-foreground hover:bg-[var(--status-error-background)] hover:text-[var(--status-error)] focus-visible:bg-[var(--status-error-background)] focus-visible:text-[var(--status-error)]')}
          aria-label="Stop generating"
          title="Stop generating"
        >
          <span className="size-2.5 rounded-[2px] bg-current" aria-hidden="true" />
        </button>
      ) : null}
    </>
  );
});
