import React from 'react';

import { toast } from '@/components/ui';
import { getChatDraftIdentityKey, readChatDraft, writeChatDraft } from '@/lib/chatDraftPersistence';
import { useComposerDictation } from '@/lib/dictation/use-composer-dictation';
import { withInlineInsertionBoundaries } from '../text';
import type { ComposerBox } from './useComposerBox';

/**
 * Dictation into the message box: the words land where the caret was when it
 * began, or after the text when that is another by then. They belong to the
 * draft on screen when the recording was finished, also when they come later.
 */
export function useBoxDictation(box: ComposerBox) {
  const dictation = useComposerDictation(() => {
    toast.info('Dictation stops after five minutes. Your words so far are being transcribed.');
    insertWords();
  });
  const { state, error, start, finish } = dictation;
  const selectionRef = React.useRef({ start: 0, end: 0, text: '' });

  React.useEffect(() => {
    if (state === 'error' && error) toast.error(error);
  }, [error, state]);

  // A failure shows through `error`.
  const insertWords = () => {
    const draft = box.shown;
    const draftKey = draft && getChatDraftIdentityKey(draft);
    finish().then((transcript) => {
      const isShown = draftKey === (box.shown && getChatDraftIdentityKey(box.shown));
      const saved = isShown ? null : readChatDraft(draft);
      const text = saved?.text ?? box.textRef.current;
      const { start, end } = text === selectionRef.current.text ? selectionRef.current : { start: text.length, end: text.length };
      const before = text.slice(0, start);
      const after = text.slice(end);
      const words = withInlineInsertionBoundaries(transcript.trim(), before, after);
      if (!words) return;
      if (!saved) box.write(before + words + after, before.length + words.length);
      else if (draft) writeChatDraft(draft, before + words + after, saved.confirmedMentions);
    }, () => {});
  };

  return {
    ...dictation,
    active: state === 'requesting-permission' || state === 'recording' || state === 'reconnecting' || state === 'transcribing',
    start: () => {
      const text = box.textRef.current;
      selectionRef.current = { ...(box.editorRef.current?.getSelection() ?? { start: text.length, end: text.length }), text };
      start().catch(() => {});
    },
    finish: insertWords,
  };
}
