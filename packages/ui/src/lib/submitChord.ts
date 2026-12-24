import type React from 'react';
import { isIMECompositionEvent } from './ime';

/** Runs `submit` on Ctrl/Cmd+Enter in a multi-line field, but not while an input method is composing. */
export const onSubmitChord = (event: React.KeyboardEvent, submit: () => void): void => {
  if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
  if (event.repeat || isIMECompositionEvent(event)) return;
  event.preventDefault();
  event.stopPropagation();
  submit();
};
