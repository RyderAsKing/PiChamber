import React from 'react';

import { Icon } from '@/components/icon/Icon';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { COMPOSER_ICON_CLASS, composerControlClass } from './footerControls';

interface ComposerAttachmentControlsProps {
  isMobile: boolean;
  disabled: boolean;
  /** Opens the file picker of the operating system. */
  onPickFiles: () => void;
  onLinkGitHub: () => void;
}

/** The attach button: a menu on desktop, straight to the file picker on phones. Memoized so typing does not close the menu. */
export const ComposerAttachmentControls = React.memo(function ComposerAttachmentControls({ isMobile, disabled, onPickFiles, onLinkGitHub }: ComposerAttachmentControlsProps) {
  const button = (
    <button
      type="button"
      className={composerControlClass(isMobile)}
      disabled={disabled}
      title="Add attachment"
      aria-label="Add attachment"
      {...(isMobile ? {
        onClick: onPickFiles,
        // Keep the tap from dismissing the keyboard. On Android's
        // resizes-content viewport the keyboard-close relayout moves this
        // button mid-tap and the click never lands.
        onMouseDown: (event: React.MouseEvent) => event.preventDefault(),
        onPointerDownCapture: (event: React.PointerEvent) => { if (event.pointerType === 'touch') event.preventDefault(); },
      } : {})}
    >
      <Icon name="add-circle" className={COMPOSER_ICON_CLASS} />
    </button>
  );
  if (isMobile) return button;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuItem onSelect={() => requestAnimationFrame(onPickFiles)}>
          <Icon name="attachment-2" />
          Attach files
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => requestAnimationFrame(onLinkGitHub)}>
          <Icon name="github" />
          Link issue / pull request
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
});
