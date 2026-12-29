import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { StopIcon } from '@/components/icons/StopIcon';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { cn } from '@/lib/utils';
import { composerControlClass } from './footerControls';

export interface ComposerActionButtonsProps {
  isMobile: boolean;
  /** There is something to send, and nothing in the way of sending it. */
  canSend: boolean;
  /** Why the message cannot be sent, where the user can do something about it. */
  disabledReason: string | null;
  /** A turn is running: Stop shows, with a follow-up button above it once something is written. */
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

/** Send while idle; Stop, and a follow-up when something is written, while a turn runs. */
export const ComposerActionButtons = React.memo(function ComposerActionButtons({
  isMobile, canSend, disabledReason, canAbort, hasContent, isSending, isShell, onPrimaryAction, onQueueMessage, onAbort,
}: ComposerActionButtonsProps) {
  const controlClass = composerControlClass(isMobile);

  if (!canAbort) {
    const ready = canSend && !isSending;
    return (
      <button
        type={isMobile ? 'button' : 'submit'}
        disabled={!ready}
        onClick={isMobile ? onPrimaryAction : undefined}
        className={cn(
          controlClass,
          'rounded-full',
          !isMobile && 'h-7 w-7',
          // Ready to send, it fills like the other finishing actions, so
          // a sendable draft is obvious at a glance; otherwise a faint disc.
          ready
            ? 'bg-[var(--primary-base)] text-[var(--primary-foreground)] hover:bg-[var(--primary-hover)]'
            : 'bg-interactive-active text-subtle-foreground',
          isShell && !isSending && 'w-auto gap-1 px-2.5 typography-ui-label font-medium',
          isSending && 'animate-pulse',
        )}
        aria-label={isSending ? 'Creating session…' : disabledReason ?? (isShell ? 'Run command' : 'Send message')}
        title={isSending ? 'Creating session…' : disabledReason ?? (isShell ? 'Run command' : undefined)}
      >
        {isSending
          ? <WorkingMark className="h-4 w-4" />
          : isShell
            ? <><Icon name="play" className="size-3.5" />Run</>
            : <Icon name="arrow-up" className="size-4" />}
      </button>
    );
  }

  return (
    <div className="relative">
      {hasContent ? (
        <button
          type="button"
          disabled={!canSend}
          onClick={onQueueMessage}
          className={cn(
            controlClass,
            'absolute z-20 bottom-full left-1/2 -translate-x-1/2 mb-1',
            canSend ? 'text-primary hover:text-primary' : 'opacity-30',
          )}
          aria-label={disabledReason ?? (isShell ? 'Run command' : 'Add follow-up')}
          title={disabledReason ?? undefined}
        >
          <Icon name="arrow-up" className="size-4" />
        </button>
      ) : null}
      <button
        type="button"
        onClick={onAbort}
        className={cn(controlClass, 'text-[var(--status-error)] hover:text-[var(--status-error)]')}
        aria-label="Stop generating"
      >
        <StopIcon className={isMobile ? 'h-6 w-6' : 'h-5 w-5'} />
      </button>
    </div>
  );
});
