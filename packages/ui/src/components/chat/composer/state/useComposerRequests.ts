import React from 'react';

import { toast } from '@/components/ui';
import { useInputStore } from '@/sync/input-store';
import { applyPendingWorktreeRestore, describeWorktreeRestoreFailure } from '../submit/worktreeFailedSend';
import { appendInlineText, appendWithLineBreaks } from '../text';
import type { ComposerBox } from './useComposerBox';

/**
 * Text other parts of the page ask the message box to take: a comment, an
 * undone message, a starter, or the prompt of a worktree send that failed.
 * Returns how to put in a starter: before what is written, which it then acts on.
 */
export function useComposerRequests(box: ComposerBox): (starter: string) => void {
  const insertStarter = React.useCallback((starter: string) => {
    const written = box.textRef.current.trimStart();
    const start = written ? `${starter.trimEnd()} ` : starter;
    box.write(start + written, start.length);
  }, [box]);

  const starter = useInputStore((state) => state.pendingStarterInsert);
  React.useEffect(() => {
    const pending = starter && useInputStore.getState().consumePendingStarterInsert();
    if (pending) insertStarter('text' in pending ? pending.text : `/${pending.name} `);
  }, [insertStarter, starter]);

  const input = useInputStore((state) => state.pendingInputText);
  React.useEffect(() => {
    const pending = input === null ? null : useInputStore.getState().consumePendingInputText();
    if (!pending?.text) return;
    const written = box.textRef.current;
    if (pending.mode === 'replace') box.set(pending.text);
    else if (pending.mode === 'append-inline') box.set(appendInlineText(written, pending.text));
    else if (pending.text.trim()) box.set(appendWithLineBreaks(written, pending.text));
    box.focusSoon();
  }, [box, input]);

  // An undone message never replaces what is being written.
  const undone = useInputStore((state) => state.pendingRevertText);
  React.useEffect(() => {
    const text = undone === null ? null : useInputStore.getState().consumePendingRevertText();
    if (!text || box.textRef.current.trim()) return;
    box.set(text);
    box.focusSoon();
  }, [box, undone]);

  const restore = useInputStore((state) => state.pendingWorktreeRestore);
  React.useEffect(() => {
    const pending = restore && useInputStore.getState().consumePendingWorktreeRestore();
    if (!pending) return;
    const result = applyPendingWorktreeRestore(pending, box.textRef.current);
    if (result.ok) {
      box.set(pending.prompt, pending.confirmedMentions);
      box.focusSoon();
      return;
    }
    const failure = describeWorktreeRestoreFailure(result, 'pending-composer');
    if (failure) toast.error(failure.title, { description: failure.description });
  }, [box, restore]);

  return insertStarter;
}
