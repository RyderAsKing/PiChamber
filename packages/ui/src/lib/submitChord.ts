import type React from 'react';

/** Runs `submit` on Ctrl/Cmd+Enter in a multi-line field, but not while an input method is composing. */
export const onSubmitChord = (event: React.KeyboardEvent, submit: () => void): void => {
  if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
  if (event.repeat || event.nativeEvent.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  submit();
};
