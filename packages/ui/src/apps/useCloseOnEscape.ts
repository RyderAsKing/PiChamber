import React from 'react';

import { keepsEscape } from '@/lib/terminalFocus';
import { useUIStore } from '@/stores/useUIStore';

/** Escape closes the open panel, unless something in it uses the key. */
export const useCloseOnEscape = (open: boolean, onClose: () => void): void => {
  React.useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Outside a dialog, the shortcut that stops a session also prevents the default.
      if (event.defaultPrevented && event.target instanceof Element && event.target.closest('[role="dialog"]')) return;
      if (keepsEscape(event.target, useUIStore.getState().fileEditorKeymap)) return;
      onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose, open]);
};
