export const getTerminalFocusOwner = (target: EventTarget | null): string | null => {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return null;
  const owner = target.closest<HTMLElement>('[data-terminal-owner]');
  if (!owner?.isConnected) return null;
  return owner.dataset.terminalOwner || null;
};

export const isTerminalEventTarget = (target: EventTarget | null): boolean => getTerminalFocusOwner(target) !== null;

/**
 * Whether the focused element keeps Escape for itself instead of letting its
 * panel or sheet close: the terminal sends it to the PTY, and the file
 * editor's Vim keymap leaves Insert mode with it.
 */
export const keepsEscape = (target: EventTarget | null, fileEditorKeymap: string): boolean => {
  if (isTerminalEventTarget(target)) return true;
  return fileEditorKeymap === 'vim'
    && typeof Element !== 'undefined'
    && target instanceof Element
    && target.closest('.cm-editor') !== null;
};
