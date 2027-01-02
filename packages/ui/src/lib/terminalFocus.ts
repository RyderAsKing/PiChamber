import { hasOpenDropdown } from '@/hooks/keyboard-shortcut-dom';

/** Dialogs and popovers. Drawers and extension dialogs have the role without `data-open`. */
const OPEN_DIALOG_SELECTOR = '[role="dialog"][data-open]';

export const getTerminalFocusOwner = (target: EventTarget | null): string | null => {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return null;
  const owner = target.closest<HTMLElement>('[data-terminal-owner]');
  if (!owner?.isConnected) return null;
  return owner.dataset.terminalOwner || null;
};

export const isTerminalEventTarget = (target: EventTarget | null): boolean => getTerminalFocusOwner(target) !== null;

/**
 * Whether something in a panel or drawer keeps Escape for itself: the terminal
 * sends it to the PTY, the file editor's Vim keymap leaves Insert mode with it,
 * and an open menu, popover or dialog closes before the panel under it does.
 * Anything else in a panel that uses Escape calls `preventDefault`.
 */
export const keepsEscape = (target: EventTarget | null, fileEditorKeymap: string): boolean => {
  if (isTerminalEventTarget(target)) return true;
  if (typeof document !== 'undefined' && (hasOpenDropdown(document) || document.querySelector(OPEN_DIALOG_SELECTOR))) return true;
  return fileEditorKeymap === 'vim'
    && typeof Element !== 'undefined'
    && target instanceof Element
    && target.closest('.cm-editor') !== null;
};
