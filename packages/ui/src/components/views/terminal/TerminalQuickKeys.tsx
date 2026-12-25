import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { Button } from '@/components/ui/button';
import type { TerminalModifier, TerminalQuickKey } from '@/lib/terminalInput';

const MODIFIERS: Array<{ key: TerminalModifier; label: string; name: string }> = [
  { key: 'ctrl', label: 'Ctrl', name: 'Control modifier' },
  { key: 'alt', label: 'Alt', name: 'Alt modifier' },
];

const ARROWS_AND_ENTER: Array<{ key: TerminalQuickKey; icon: IconName; name: string }> = [
  { key: 'arrow-up', icon: 'arrow-up', name: 'Arrow up' },
  { key: 'arrow-left', icon: 'arrow-left', name: 'Arrow left' },
  { key: 'arrow-down', icon: 'arrow-down', name: 'Arrow down' },
  { key: 'arrow-right', icon: 'arrow-right', name: 'Arrow right' },
  { key: 'enter', icon: 'arrow-go-back', name: 'Enter' },
];

type TerminalQuickKeysProps = {
  isTouch: boolean;
  modifier: TerminalModifier | null;
  disabled: boolean;
  onKey: (key: TerminalQuickKey) => void;
  onModifier: (modifier: TerminalModifier) => void;
};

/** Keys a phone's keyboard lacks. Ctrl and Alt hold for the next key. */
export const TerminalQuickKeys = ({ isTouch, modifier, disabled, onKey, onModifier }: TerminalQuickKeysProps) => {
  const shared = {
    type: 'button',
    size: isTouch ? 'lg' : 'xs',
    disabled,
    // A press must not take the focus from the terminal: that closes the keyboard.
    onPointerDown: (event: React.PointerEvent) => { if (isTouch) event.preventDefault(); },
  } as const;
  const iconKey = ({ key, icon, name }: (typeof ARROWS_AND_ENTER)[number]) => (
    <Button key={key} {...shared} variant="outline" className={isTouch ? 'w-10 p-0' : 'w-9 p-0'} onClick={() => onKey(key)} aria-label={name}>
      <Icon name={icon} className="size-4" />
    </Button>
  );
  return (
    <>
      <Button {...shared} variant="outline" onClick={() => onKey('esc')}>Esc</Button>
      {iconKey({ key: 'tab', icon: 'arrow-right', name: 'Tab' })}
      {MODIFIERS.map(({ key, label, name }) => (
        <Button
          key={key}
          {...shared}
          variant="chip"
          aria-pressed={modifier === key}
          aria-label={name}
          className={isTouch ? 'px-3' : 'px-2'}
          onClick={() => onModifier(key)}
        >
          <span className="text-xs font-medium">{label}</span>
        </Button>
      ))}
      {ARROWS_AND_ENTER.map(iconKey)}
    </>
  );
};
