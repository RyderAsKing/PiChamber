import React from 'react';

import { isIMECompositionEvent } from '@/lib/ime';
import type { ComposerEditorHandle } from '../editor/ComposerEditor';
import type { AutocompleteKind } from '../language/triggers';
import type { ComposerPickerHandle } from '../ui/ComposerPicker';

export interface UseComposerKeyNavigationOptions {
  inputMode: 'normal' | 'shell';
  setInputMode: (mode: 'normal' | 'shell') => void;
  /** `!!` shell mode: the command is not sent to the model. */
  shellExcludeFromContext?: boolean;
  setShellExcludeFromContext?: (value: boolean) => void;
  message: string;
  setMessage: (message: string) => void;
  openAutocomplete: AutocompleteKind | null;
  pickerRef: React.RefObject<ComposerPickerHandle | null>;
  composerRef: React.RefObject<ComposerEditorHandle | null>;
  messageHistory: { older: (current: string) => string | null; newer: () => string | null };
  isMobile: boolean;
  hasContent: boolean;
  currentSessionId: string | null;
  sessionPhase: string;
  /** An extension command is running without an agent turn: input queues. */
  commandRunning?: boolean;
  followUpBehavior: 'queue' | 'steer';
  handleSubmit: (options?: { delivery?: 'steer' }) => void | Promise<void>;
  handleQueueMessage: () => Promise<void>;
}

const PICKER_KEYS = new Set(['Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown']);

const WRAP_PAIRS: Record<string, [string, string]> = {
  '`': ['`', '`'],
  '*': ['*', '*'],
  _: ['_', '_'],
  '~': ['~', '~'],
  '(': ['(', ')'],
  '[': ['[', ']'],
  '{': ['{', '}'],
  '"': ['"', '"'],
  "'": ["'", "'"],
};

/** What a key puts in place of the selection when it does more than type itself: a pair around it, or a whole code fence. */
function pairedInsertion(message: string, start: number, end: number, key: string): { text: string; caretStart: number; caretEnd: number } | null {
  if (end > start) {
    const pair = WRAP_PAIRS[key];
    return pair ? { text: `${pair[0]}${message.slice(start, end)}${pair[1]}`, caretStart: start + 1, caretEnd: end + 1 } : null;
  }
  return key === '`' && /(^|\n)``$/.test(message.slice(0, start))
    ? { text: '`\n\n```', caretStart: start + 2, caretEnd: start + 2 }
    : null;
}

export function useComposerKeyNavigation({
  inputMode,
  setInputMode,
  shellExcludeFromContext,
  setShellExcludeFromContext,
  message,
  setMessage,
  openAutocomplete,
  pickerRef,
  composerRef,
  messageHistory,
  isMobile,
  hasContent,
  currentSessionId,
  sessionPhase,
  commandRunning = false,
  followUpBehavior,
  handleSubmit,
  handleQueueMessage,
}: UseComposerKeyNavigationOptions): (e: KeyboardEvent) => void {
  return React.useCallback(
    (e: KeyboardEvent) => {
      // Early return during IME composition to prevent interference with autocomplete.
      if (isIMECompositionEvent(e)) return;

      if (inputMode === 'shell' && e.key === 'Escape') {
        e.preventDefault();
        setInputMode('normal');
        return;
      }

      if (inputMode === 'shell' && e.key === 'Backspace' && message.length === 0) {
        e.preventDefault();
        // Backspace undoes one `!` at a time: `!!` → `!` → normal.
        if (shellExcludeFromContext && setShellExcludeFromContext) setShellExcludeFromContext(false);
        else setInputMode('normal');
        return;
      }

      if (openAutocomplete && PICKER_KEYS.has(e.key) && pickerRef.current?.handleKeyDown(e.key)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      // Handle ArrowUp/ArrowDown for message history navigation
      const isAnyAutocompleteOpen = openAutocomplete !== null;
      const cursorAtStart =
        composerRef.current?.getSelection().start === 0 &&
        composerRef.current?.getSelection().end === 0;
      const cursorAtEnd =
        composerRef.current?.getSelection().start === message.length &&
        composerRef.current?.getSelection().end === message.length;
      const canNavigateHistoryUp = !isAnyAutocompleteOpen && (message.length === 0 || cursorAtStart);
      const canNavigateHistoryDown = !isAnyAutocompleteOpen && (message.length === 0 || cursorAtEnd);

      // Markdown-aware auto-pairing (source mode), normal input only.
      if (inputMode === 'normal' && !isAnyAutocompleteOpen && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const editor = composerRef.current;
        const { start, end } = editor?.getSelection() ?? { start: -1, end: -1 };
        const insertion = editor && start >= 0 ? pairedInsertion(message, start, end, e.key) : null;
        if (editor && insertion) {
          e.preventDefault();
          // Through the editor, not `setMessage`: a rewritten value puts the
          // caret at the end of the message.
          editor.replaceRange(start, end, insertion.text);
          editor.setSelection(insertion.caretStart, insertion.caretEnd);
          return;
        }
      }

      if (e.key === 'ArrowUp' && canNavigateHistoryUp) {
        e.preventDefault();
        const recalled = messageHistory.older(message);
        if (recalled !== null) {
          setMessage(recalled);
          requestAnimationFrame(() => composerRef.current?.setSelection(0, 0));
        }
        return;
      }

      if (e.key === 'ArrowDown' && canNavigateHistoryDown) {
        e.preventDefault();
        const recalled = messageHistory.newer();
        if (recalled !== null) setMessage(recalled);
        return;
      }

      // Handle Enter/Ctrl+Enter based on selected follow-up behavior.
      if (e.key === 'Enter' && !e.shiftKey && (!isMobile || e.ctrlKey || e.metaKey)) {
        e.preventDefault();

        const isCtrlEnter = e.ctrlKey || e.metaKey;
        const canQueue =
          inputMode === 'normal' && hasContent && currentSessionId && sessionPhase !== 'idle';

        if (commandRunning && canQueue) {
          // Like Pi, input waits for a running command; there is nothing to
          // steer and sending now would start a second run.
          void handleQueueMessage();
        } else if (followUpBehavior === 'queue') {
          if (isCtrlEnter || !canQueue) {
            handleSubmit();
          } else {
            void handleQueueMessage();
          }
        } else {
          // steer: Enter steers into the running turn, Ctrl+Enter sends now.
          if (isCtrlEnter || !canQueue) {
            handleSubmit();
          } else {
            handleSubmit({ delivery: 'steer' });
          }
        }
      }
    },
    [
      commandRunning,
      composerRef,
      currentSessionId,
      followUpBehavior,
      handleQueueMessage,
      handleSubmit,
      hasContent,
      inputMode,
      isMobile,
      message,
      messageHistory,
      openAutocomplete,
      pickerRef,
      sessionPhase,
      setInputMode,
      setMessage,
      setShellExcludeFromContext,
      shellExcludeFromContext,
    ]
  );
}
