import { useUIStore } from '@/stores/useUIStore';

const INTERACTIVE_SELECTOR = [
  'a[href]', 'button', 'input', 'select', 'textarea', '[contenteditable="true"]',
  ...['button', 'combobox', 'dialog', 'listbox', 'menu', 'menuitem', 'option', 'textbox'].map((role) => `[role="${role}"]`),
].join(',');

/** Something in the chat that takes clicks and keys itself. */
export const isInteractiveTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && target.closest(INTERACTIVE_SELECTOR) !== null;

export const hasBlockingChatOverlay = (): boolean => {
  const { isCommandPaletteOpen, isHelpDialogOpen, isSettingsDialogOpen } = useUIStore.getState();
  return isCommandPaletteOpen || isHelpDialogOpen || isSettingsDialogOpen;
};
