import { isIMECompositionEvent } from '@/lib/ime';
import type { ComposerMode } from '../submit/useComposerSubmit';
import type { ComposerBox } from './useComposerBox';
import type { ComposerMenu } from './useComposerMenu';
import type { useMessageHistory } from './useMessageHistory';

const PICKER_KEYS = new Set(['Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown']);

const WRAP_PAIRS: Record<string, [string, string]> = {
  '`': ['`', '`'],
  '*': ['*', '*'],
  _: ['_', '_'],
  '~': ['~', '~'],
  '(': ['(', ')'],
  '[': ['[', ']'],
  '{': ['{', '}'],
  '"': ['"', '"'],
  "'": ["'", "'"],
};

/** What a key puts in place of the selection when it does more than type itself: a pair around it, or a whole code fence. */
function pairedInsertion(message: string, start: number, end: number, key: string): { text: string; caretStart: number; caretEnd: number } | null {
  if (end > start) {
    const pair = WRAP_PAIRS[key];
    return pair ? { text: `${pair[0]}${message.slice(start, end)}${pair[1]}`, caretStart: start + 1, caretEnd: end + 1 } : null;
  }
  return key === '`' && /(^|\n)``$/.test(message.slice(0, start))
    ? { text: '`\n\n```', caretStart: start + 2, caretEnd: start + 2 }
    : null;
}

interface ComposerKeys {
  box: ComposerBox;
  menu: ComposerMenu;
  history: ReturnType<typeof useMessageHistory>;
  mode: ComposerMode;
  setMode: (mode: ComposerMode) => void;
  /** Puts a whole message in the box, as the kind its `!` make it. */
  showMessage: (message: string) => void;
  isMobile: boolean;
  /** Enter; `now` with Ctrl or Cmd held. */
  onEnter: (now: boolean) => void;
}

/** What the message box does with a key before the editor sees it. Returns whether it took the key. */
export function handleComposerKey(event: KeyboardEvent, { box, menu, history, mode, setMode, showMessage, isMobile, onEnter }: ComposerKeys): boolean {
  const editor = box.editorRef.current;
  if (!editor || isIMECompositionEvent(event)) return false;
  const { key } = event;
  const text = box.textRef.current;
  const { start, end } = editor.getSelection();
  const withModifier = event.ctrlKey || event.metaKey;
  const withAnyModifier = withModifier || event.altKey;
  const plainArrow = !withAnyModifier && !event.shiftKey;

  if (mode !== 'normal' && (key === 'Escape' || (key === 'Backspace' && !text))) {
    // Backspace takes back one `!` at a time.
    setMode(key === 'Backspace' && mode === 'shell-private' ? 'shell' : 'normal');
  } else if (menu.kind && (!withAnyModifier || key === 'Enter') && PICKER_KEYS.has(key) && menu.pickerRef.current?.handleKeyDown(key)) {
    event.stopPropagation();
  } else if (!menu.kind && plainArrow && key === 'ArrowUp' && end === 0) {
    const recalled = history.older(box.marks + text);
    if (recalled !== null) {
      showMessage(recalled);
      // Stays at the start, so the next press goes further back.
      requestAnimationFrame(() => editor.setSelection(0));
    }
  } else if (!menu.kind && plainArrow && key === 'ArrowDown' && start === text.length) {
    const recalled = history.newer(box.marks + text);
    if (recalled !== null) showMessage(recalled);
  } else if (key === 'Enter' && !event.shiftKey && (!isMobile || withModifier)) {
    onEnter(withModifier);
  } else {
    const paired = mode === 'normal' && !menu.kind && !withModifier && !event.altKey
      ? pairedInsertion(text, start, end, key)
      : null;
    if (!paired) return false;
    editor.replaceRange(start, end, paired.text);
    editor.setSelection(paired.caretStart, paired.caretEnd);
  }
  event.preventDefault();
  return true;
}
