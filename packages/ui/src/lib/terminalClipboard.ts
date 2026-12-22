import { isMacOS } from '@/lib/utils';

type KeyPress = Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'shiftKey' | 'metaKey' | 'altKey'>;

/**
 * Whether a key press asks to copy the terminal's selection: Cmd+C on a Mac,
 * Ctrl+Shift+C or Ctrl+Insert elsewhere. Ctrl+C always goes to the program,
 * and pasting is left to the browser's own paste event.
 */
export const isTerminalCopyKey = (event: KeyPress, mac = isMacOS()): boolean => {
  if (event.altKey) return false;
  const isC = event.key.length === 1 ? event.key.toLowerCase() === 'c' : event.code === 'KeyC';
  if (mac) return isC && event.metaKey && !event.ctrlKey && !event.shiftKey;
  if (event.metaKey || !event.ctrlKey) return false;
  return event.shiftKey ? isC : event.key === 'Insert';
};

export async function readClipboardText(): Promise<string | null> {
  return await navigator.clipboard?.readText?.().catch(() => null) || null;
}
