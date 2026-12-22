import React from 'react';

import { toast } from '@/components/ui';
import { useComposerDictation } from '@/lib/dictation/use-composer-dictation';
import { withInlineInsertionBoundaries } from '../text';
import type { ComposerBox } from './useComposerBox';

/** Dictation into the message box: the words land where the caret was when it began. */
export function useBoxDictation(box: ComposerBox) {
  const dictation = useComposerDictation();
  const { state, error, start, finish } = dictation;
  const selectionRef = React.useRef({ start: 0, end: 0 });

  React.useEffect(() => {
    if (state === 'error' && error) toast.error(error);
  }, [error, state]);

  return {
    ...dictation,
    active: state === 'requesting-permission' || state === 'recording' || state === 'reconnecting' || state === 'transcribing',
    // A failure of either shows through `error`.
    start: () => {
      selectionRef.current = box.editorRef.current?.getSelection() ?? selectionRef.current;
      start().catch(() => {});
    },
    finish: () => {
      finish().then((transcript) => {
        const text = box.textRef.current;
        const before = text.slice(0, selectionRef.current.start);
        const after = text.slice(selectionRef.current.end);
        const words = withInlineInsertionBoundaries(transcript.trim(), before, after);
        if (words) box.write(before + words + after, before.length + words.length);
      }, () => {});
    },
  };
}
