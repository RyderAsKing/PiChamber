import React from 'react';

import type { ComposerEditorHandle } from '../editor/ComposerEditor';
import type { CommandInfo } from '../../CommandAutocomplete';

export interface UseComposerAutocompleteHandlersOptions {
  composerRef: React.RefObject<ComposerEditorHandle | null>;
  message: string;
  setMessage: (message: string) => void;
  updateAutocompleteState: (text: string, cursor: number) => void;
  closeAutocomplete: () => void;
  confirmedMentionsRef: React.MutableRefObject<Set<string>>;
  toMentionPath: (filePath: string) => string;
}

export interface UseComposerAutocompleteHandlersReturn {
  handleFileSelect: (file: { name: string; path: string; relativePath?: string }) => void;
  handleSnippetSelect: (_snippet: unknown, trigger: string) => void;
  handleCommandSelect: (command: CommandInfo) => void;
}

/** Puts the picked name in place of the token being typed, or at the caret when there is none. */
function replaceToken(message: string, caret: number, prefix: '@' | '#', name: string): { newMessage: string; nextCursor: number } {
  const typed = message.slice(0, caret).lastIndexOf(prefix);
  const start = typed === -1 ? caret : typed;
  return {
    newMessage: `${message.slice(0, start)}${prefix}${name} ${message.slice(caret)}`,
    nextCursor: start + name.length + 2,
  };
}

export function useComposerAutocompleteHandlers({
  composerRef,
  message,
  setMessage,
  updateAutocompleteState,
  closeAutocomplete,
  confirmedMentionsRef,
  toMentionPath,
}: UseComposerAutocompleteHandlersOptions): UseComposerAutocompleteHandlersReturn {
  const handleFileSelect = React.useCallback(
    (file: { name: string; path: string; relativePath?: string }) => {
      const cursorPosition = composerRef.current?.getSelection().start || 0;
      const mentionPath =
        file.relativePath && file.relativePath.trim().length > 0
          ? file.relativePath.trim()
          : toMentionPath(file.path) || file.name;

      confirmedMentionsRef.current.add(mentionPath);

      const { newMessage, nextCursor } = replaceToken(message, cursorPosition, '@', mentionPath);
      setMessage(newMessage);
      requestAnimationFrame(() => {
        if (composerRef.current) {
          composerRef.current.setSelection(nextCursor);
        }
        updateAutocompleteState(newMessage, nextCursor);
      });

      closeAutocomplete();
      composerRef.current?.focus();
    },
    [closeAutocomplete, composerRef, confirmedMentionsRef, message, setMessage, toMentionPath, updateAutocompleteState]
  );

  const handleSnippetSelect = React.useCallback(
    (_snippet: unknown, trigger: string) => {
      const cursorPosition = composerRef.current?.getSelection().start ?? message.length;
      const { newMessage, nextCursor } = replaceToken(message, cursorPosition, '#', trigger);
      setMessage(newMessage);
      requestAnimationFrame(() => {
        if (composerRef.current) {
          composerRef.current.setSelection(nextCursor);
        }
        updateAutocompleteState(newMessage, nextCursor);
      });
      closeAutocomplete();
      composerRef.current?.focus();
    },
    [closeAutocomplete, composerRef, message, setMessage, updateAutocompleteState]
  );

  const handleCommandSelect = React.useCallback(
    (command: CommandInfo) => {
      // Insert the executable invocation Pi resolves (`review`,
      // `skill:code-review`, or a registered extension name). Keyboard and
      // mouse selection share this path so they produce identical text.
      const invocation = command.invocationName ?? command.name;
      setMessage(`/${invocation} `);
      closeAutocomplete();

      const refocus = () => {
        if (composerRef.current) {
          try {
            composerRef.current.focus({ preventScroll: true });
          } catch {
            composerRef.current.focus();
          }
          composerRef.current.setSelection(
            composerRef.current.getValue().length,
            composerRef.current.getValue().length
          );
        }
      };

      requestAnimationFrame(() => {
        refocus();
        requestAnimationFrame(refocus);
      });
      setTimeout(refocus, 60);
    },
    [closeAutocomplete, composerRef, setMessage]
  );

  return {
    handleFileSelect,
    handleSnippetSelect,
    handleCommandSelect,
  };
}
