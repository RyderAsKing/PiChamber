import React from 'react';

import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { useTransientValue } from '@/hooks/useTransientValue';
import { cn } from '@/lib/utils';
import { useMessageHistoryAction } from './useMessageHistoryActions';

const ACTION_CLASS = 'h-8 w-8 text-muted-foreground bg-transparent hover:text-foreground hover:!bg-transparent active:!bg-transparent focus-visible:!bg-transparent focus-visible:ring-2 focus-visible:ring-primary/50';

export const MessageActionButton: React.FC<{
  icon: IconName;
  /** The tooltip, and the button's name unless `ariaLabel` says more. */
  label: string;
  ariaLabel?: string;
  busy?: boolean;
  disabled?: boolean;
  iconClassName?: string;
  onClick: () => void;
}> = ({ icon, label, ariaLabel = label, busy = false, disabled = false, iconClassName, onClick }) => (
  <Tooltip>
    <TooltipTrigger asChild>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        disabled={disabled}
        aria-label={ariaLabel}
        className={cn(ACTION_CLASS, disabled && 'opacity-50')}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onClick();
        }}
      >
        {busy
          ? <WorkingMark className="h-3.5 w-3.5" />
          : <Icon name={icon} className={cn('h-3.5 w-3.5', iconClassName)} />}
      </Button>
    </TooltipTrigger>
    <TooltipContent sideOffset={6}>{label}</TooltipContent>
  </Tooltip>
);

/**
 * What can be done with one message. Touch screens keep Copy in view and put
 * the rest behind one menu with written labels, so the row stays quiet.
 */
export const MessageActions: React.FC<{
  sessionId: string | undefined;
  messageId: string;
  isTouch: boolean;
  /** The newest answer is already the current state, so it offers no Revert. */
  showRevert: boolean;
  copyLabel: string;
  /** Resolves to whether the text was copied. Absent when there is none. */
  onCopy?: () => Promise<boolean>;
  onSaveImage?: () => Promise<void>;
}> = React.memo(({ sessionId, messageId, isTouch, showRevert, copyLabel, onCopy, onSaveImage }) => {
  const revert = useMessageHistoryAction('revert', sessionId, messageId);
  const fork = useMessageHistoryAction('fork', sessionId, messageId);
  const { value: copied, show: showCopied } = useTransientValue(false, 2000);
  const [savingImage, setSavingImage] = React.useState(false);

  const saveImage = onSaveImage && (async () => {
    setSavingImage(true);
    await onSaveImage();
    setSavingImage(false);
  });
  const copyButton = onCopy ? (
    <MessageActionButton
      key="copy"
      icon={copied ? 'check' : 'file-copy'}
      iconClassName={copied ? 'text-[color:var(--status-success)]' : undefined}
      label={copyLabel}
      ariaLabel="Copy message text"
      onClick={async () => {
        if (await onCopy()) showCopied(true);
      }}
    />
  ) : null;

  if (isTouch) {
    return (
      <>
        {copyButton}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="More message actions"
              className={ACTION_CLASS}
              onPointerDown={(event) => event.stopPropagation()}
            >
              {revert.busy || fork.busy || savingImage
                ? <WorkingMark size="sm" className="h-3.5 w-3.5" />
                : <Icon name="more-fill" className="h-3.5 w-3.5" />}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-44">
            {showRevert ? (
              <DropdownMenuItem disabled={revert.disabled} onSelect={() => void revert.run()}>Revert to here</DropdownMenuItem>
            ) : null}
            <DropdownMenuItem disabled={fork.disabled} onSelect={() => void fork.run()}>Fork to new session</DropdownMenuItem>
            {saveImage ? (
              <DropdownMenuItem disabled={savingImage} onSelect={() => void saveImage()}>Save as image</DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </>
    );
  }

  return (
    <>
      {showRevert ? (
        <MessageActionButton
          key="revert"
          icon="history"
          label="Revert to here"
          ariaLabel="Revert conversation to here"
          busy={revert.busy}
          disabled={revert.disabled}
          onClick={() => void revert.run()}
        />
      ) : null}
      <MessageActionButton
        key="fork"
        icon="git-branch"
        label="Fork to new session"
        ariaLabel="Fork conversation from here"
        busy={fork.busy}
        disabled={fork.disabled}
        onClick={() => void fork.run()}
      />
      {copyButton}
      {saveImage ? (
        <MessageActionButton
          key="image"
          icon="image-download"
          label={savingImage ? 'Saving image...' : 'Save as image'}
          busy={savingImage}
          disabled={savingImage}
          iconClassName="h-4 w-4"
          onClick={() => void saveImage()}
        />
      ) : null}
    </>
  );
});

MessageActions.displayName = 'MessageActions';
