import React from 'react';

import { cn } from '@/lib/utils';

export interface ComposerFooterProps {
  isMobile: boolean;
  /** The one-line box of Mini Chat, which has no room for the model and plugins. */
  isInline: boolean;
  /** The text has several lines, so Mini Chat's controls move to the last one. */
  alignToolsEnd: boolean;
  /** A new session is being made, so the model can no longer change. */
  isSending: boolean;
  attachments: React.ReactNode;
  /** The model and thinking pickers. */
  model: React.ReactNode;
  /** Switches that plugins and extensions add. */
  plugins: React.ReactNode;
  /** Dictation, then send or stop. */
  actions: React.ReactNode;
  /** The text itself. */
  children: React.ReactNode;
}

/** The message box around its text: the controls stand below it, or beside it in Mini Chat. */
export function ComposerFooter({ isMobile, isInline, alignToolsEnd, isSending, attachments, model, plugins, actions, children }: ComposerFooterProps) {
  if (isInline) {
    const align = alignToolsEnd ? 'self-end' : 'self-center';
    return (
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-1.5 px-1.5 py-1" data-chat-input-footer="true">
        <div className={cn('flex min-w-0 items-center', align)}>{attachments}</div>
        <div className="min-w-0">{children}</div>
        <div className={cn('flex min-w-0 items-center justify-end gap-x-1.5', align)}>{actions}</div>
      </div>
    );
  }

  const modelPicker = model ? (
    <div
      className={cn(
        // On phones the pickers shrink to what a plugin button beside Send
        // leaves them, instead of scrolling a label out of view. On desktop
        // they keep natural width while room allows, and shrink before
        // colliding with plugin controls or Send when the footer narrows.
        isMobile ? (plugins ? 'min-w-0 flex-1' : 'w-max shrink-0') : 'min-w-0 shrink',
        isSending && 'pointer-events-none opacity-60',
      )}
      inert={isSending || undefined}
    >
      {model}
    </div>
  ) : null;
  // Grows only for plugin switches, which need the free space to measure.
  const grow = plugins ? 'flex-1' : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 min-w-0 flex-1">{children}</div>
      <div
        className={cn(
          'flex flex-shrink-0 items-center justify-between gap-x-1.5',
          // On phones Send keeps the same distance from the right and bottom
          // edges as the text and the attach button keep from the left.
          isMobile ? 'pl-1.5 pr-3 pt-1.5 pb-3' : 'px-2 pb-2 pt-1',
        )}
        data-chat-input-footer="true"
      >
        {isMobile ? (
          <div className={cn('composer-mobile-actions flex min-w-0 items-center gap-x-2 overflow-x-auto pl-1', grow)} data-no-drawer-swipe="true">
            {attachments}
            {modelPicker}
          </div>
        ) : (
          <div className={cn('flex min-w-0 items-center gap-x-0.5', grow)}>
            {attachments}
            {modelPicker}
            {plugins}
          </div>
        )}
        <div className={cn('flex shrink-0 items-center', isMobile ? 'min-w-0 justify-end gap-x-1.5' : 'gap-x-1.5')}>
          {/* Beside Send, outside the scrolling strip, so it never scrolls out of view. */}
          {isMobile ? plugins : null}
          {actions}
        </div>
      </div>
    </div>
  );
}
