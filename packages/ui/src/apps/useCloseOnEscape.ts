import React from 'react';

import { keepsEscape } from '@/lib/terminalFocus';
import { useUIStore } from '@/stores/useUIStore';

/** Escape closes the open panel, unless the terminal or a Vim editor has the keyboard. */
export const useCloseOnEscape = (open: boolean, onClose: () => void): void => {
  React.useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (keepsEscape(event.target, useUIStore.getState().fileEditorKeymap)) return;
      onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose, open]);
};
