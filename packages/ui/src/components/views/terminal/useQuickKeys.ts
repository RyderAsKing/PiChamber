import React from 'react';
import { applyTerminalModifier, terminalControlCharacter, terminalSequenceForKey, type TerminalModifier, type TerminalQuickKey } from '@/lib/terminalInput';

const KEYS: Record<string, TerminalQuickKey | undefined> = {
  Tab: 'tab',
  Enter: 'enter',
  ArrowUp: 'arrow-up',
  ArrowDown: 'arrow-down',
  ArrowLeft: 'arrow-left',
  ArrowRight: 'arrow-right',
  Escape: 'esc',
};

/** Ctrl and Alt buttons that hold for the next key, whether typed or pressed on screen. */
export const useQuickKeys = ({ enabled, send, focus }: { enabled: boolean; send: (data: string) => void; focus: () => void }) => {
  const [held, setHeld] = React.useState<TerminalModifier | null>(null);
  const modifier = enabled ? held : null;

  const release = () => {
    setHeld(null);
    focus();
  };
  const type = (data: string) => {
    send(modifier ? applyTerminalModifier(data, modifier) : data);
    if (modifier) release();
  };
  const pressKey = (key: TerminalQuickKey) => {
    send(terminalSequenceForKey(key, modifier));
    release();
  };

  // The terminal sends what is typed, but knows nothing of the held button for
  // arrows, or for Ctrl with a letter that types nothing.
  const onKeyDown = (event: KeyboardEvent) => {
    const key = KEYS[event.key];
    const letter = /^Key[A-Z]$/.test(event.code) ? event.code.slice(3) : event.key;
    const control = modifier === 'ctrl' && letter.length === 1 ? terminalControlCharacter(letter) : null;
    if (event.repeat || (!key && !control)) return;
    event.preventDefault();
    event.stopPropagation();
    if (key) {
      pressKey(key);
      return;
    }
    send(control ?? '');
    release();
  };
  const latest = React.useRef(onKeyDown);
  latest.current = onKeyDown;
  React.useEffect(() => {
    if (!modifier) return;
    const listen = (event: KeyboardEvent) => latest.current(event);
    window.addEventListener('keydown', listen);
    return () => window.removeEventListener('keydown', listen);
  }, [modifier]);

  return {
    modifier,
    type,
    pressKey,
    toggleModifier: (next: TerminalModifier) => {
      setHeld(modifier === next ? null : next);
      focus();
    },
  };
};
