import { isMacOS } from '@/lib/utils';
import { isDesktopShell } from '@/lib/desktop';

type ShortcutModifier = 'mod' | 'shift' | 'alt' | 'option' | 'ctrl';
type ShortcutKey = string;
export type ShortcutCombo = string;

export const UNASSIGNED_SHORTCUT: ShortcutCombo = '__unassigned__';

interface ShortcutAction {
  id: string;
  defaultCombo: ShortcutCombo;
  label: string;
  description?: string;
  customizable?: boolean;
}

interface ParsedShortcut {
  modifiers: Set<ShortcutModifier>;
  key: ShortcutKey;
}

const MODIFIER_KEY_MAP: Record<string, ShortcutModifier> = {
  'mod': 'mod',
  'shift': 'shift',
  'alt': 'alt',
  'option': 'alt',
  'ctrl': 'ctrl',
  'meta': 'mod',
  'cmd': 'mod',
  'command': 'mod',
};

// Mac symbols where ⌘ shows; elsewhere every modifier is a word, so a
// shortcut never mixes "Ctrl" with "⇧".
const isDesktopMac = (): boolean => isMacOS() && isDesktopShell();

function displayLabelForModifier(modifier: ShortcutModifier): string {
  const macSymbols = isDesktopMac();
  switch (modifier) {
    case 'mod': return macSymbols ? '⌘' : 'Ctrl';
    case 'shift': return macSymbols ? '⇧' : 'Shift';
    case 'alt':
    case 'option': return macSymbols ? '⌥' : 'Alt';
    case 'ctrl': return macSymbols ? '⌃' : 'Ctrl';
  }
}

// Physical `event.key` values (lowercased) that satisfy each modifier while a
// chord is being held. `mod` maps to the platform primary key; on web macOS it
// accepts either Meta or Ctrl, matching eventMatchesShortcut.
function modifierKeyAliases(modifier: ShortcutModifier): readonly string[] {
  switch (modifier) {
    case 'mod': return isDesktopMac() ? ['meta'] : isMacOS() ? ['meta', 'control'] : ['control'];
    case 'shift': return ['shift'];
    case 'alt':
    case 'option': return ['alt'];
    case 'ctrl': return ['control'];
  }
}

const KEY_LABEL_MAP: Record<string, string> = {
  'comma': ',',
  'period': '.',
  'enter': 'Enter',
  'escape': 'Esc',
  'tab': 'Tab',
  'space': 'Space',
  'backspace': '⌫',
  'delete': '⌦',
  'arrowup': '↑',
  'arrowdown': '↓',
  'arrowleft': '←',
  'arrowright': '→',
  'home': 'Home',
  'end': 'End',
  'pageup': 'Page Up',
  'pagedown': 'Page Down',
};

const MODIFIER_PRIORITY: ShortcutModifier[] = ['mod', 'ctrl', 'shift', 'alt'];

const SHIFTED_KEY_BASE_MAP: Record<string, string> = {
  '{': '[',
  '}': ']',
  ':': ';',
  '"': "'",
  '<': ',',
  '>': '.',
  '?': '/',
  '|': '\\',
  '~': '`',
  '!': '1',
  '@': '2',
  '#': '3',
  '$': '4',
  '%': '5',
  '^': '6',
  '&': '7',
  '*': '8',
  '(': '9',
  ')': '0',
};

function isUnassignedShortcut(combo: ShortcutCombo): boolean {
  return combo.trim().toLowerCase() === UNASSIGNED_SHORTCUT;
}

function keyToShortcutToken(key: string): string {
  const lowered = key.toLowerCase();

  if (lowered === ',') return 'comma';
  if (lowered === '.') return 'period';
  if (lowered === ' ') return 'space';
  if (lowered === 'esc') return 'escape';
  if (lowered === '+') return 'plus';
  if (lowered === '-' || lowered === '_') return 'minus';
  if (lowered === 'arrowup') return 'arrowup';
  if (lowered === 'arrowdown') return 'arrowdown';
  if (lowered === 'arrowleft') return 'arrowleft';
  if (lowered === 'arrowright') return 'arrowright';

  return SHIFTED_KEY_BASE_MAP[lowered] ?? lowered;
}

type KeyPress = Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'> & { code?: string };

/**
 * Resolves the physical letter/digit when Alt/Option substitutes a symbol (for
 * example Option+J producing "∆" on macOS) so recording and matching agree.
 */
function resolveEventKey(event: Pick<KeyPress, 'key' | 'altKey' | 'code'>): string {
  if (event.altKey && typeof event.code === 'string') {
    if (event.code.startsWith('Key') && event.code.length === 4) {
      return event.code.slice(3).toLowerCase();
    }
    if (event.code.startsWith('Digit') && event.code.length === 6) {
      return event.code.slice(5);
    }
  }
  return event.key;
}

/**
 * The combo a key press makes, for a field that records one. Null while only
 * modifiers are held, unless modifiers alone will do (a chord's prefix), and
 * for Tab, which must keep moving the focus out of the field.
 *
 * On macOS Desktop, Command (`metaKey`) records as `mod` and Control (`ctrlKey`)
 * records distinctly as `ctrl`, so Control+Tab / Control+[ round-trip cleanly
 * instead of becoming ⌘+Tab / ⌘+[.
 */
export function comboFromKeyEvent(event: KeyPress, { modifiersAlone = false } = {}): ShortcutCombo | null {
  const desktopMac = isDesktopMac();
  const key = event.key.toLowerCase();
  // Keep Ctrl distinct from Mod on macOS Desktop, and for Ctrl+Tab everywhere
  // so a Windows/Linux binding does not sync to macOS Desktop as OS-reserved Cmd+Tab.
  const keepCtrlDistinct = desktopMac || (key === 'tab' && event.ctrlKey && !event.metaKey);
  const modifiers = [
    (keepCtrlDistinct ? event.metaKey : (event.metaKey || event.ctrlKey)) && 'mod',
    keepCtrlDistinct && event.ctrlKey && 'ctrl',
    event.shiftKey && 'shift',
    event.altKey && 'alt',
  ].filter((modifier) => modifier !== false);
  if (['shift', 'control', 'alt', 'meta'].includes(key)) {
    return modifiersAlone && modifiers.length > 0 ? normalizeCombo(modifiers.join('+')) : null;
  }
  const token = keyToShortcutToken(resolveEventKey(event));
  if (!token || (key === 'tab' && !modifiers.some((modifier) => modifier !== 'shift'))) return null;
  return normalizeCombo([...modifiers, token].join('+'));
}

const SHORTCUT_ACTIONS: ReadonlyArray<ShortcutAction> = [
  {
    id: 'open_command_palette',
    defaultCombo: 'mod+p',
    label: 'Open command palette',
    description: 'Open the command palette',
    customizable: true,
  },
  {
    id: 'focus_input',
    defaultCombo: 'mod+i',
    label: 'Focus input',
    description: 'Focus the chat input field',
    customizable: true,
  },
  {
    id: 'open_settings',
    defaultCombo: 'mod+comma',
    label: 'Open settings',
    description: 'Open the settings panel',
    customizable: true,
  },
  {
    id: 'toggle_terminal',
    defaultCombo: 'mod+j',
    label: 'Toggle terminal dock',
    description: 'Toggle the bottom terminal dock',
    customizable: true,
  },
  {
    id: 'add_selection_to_chat',
    defaultCombo: 'mod+l',
    label: 'Add selection to chat',
    description: 'Add the selected text to the chat input',
    customizable: true,
  },
  {
    id: 'toggle_sidebar',
    defaultCombo: 'mod+alt+l',
    label: 'Toggle sidebar',
    description: 'Toggle the session sidebar',
    customizable: true,
  },
  {
    id: 'open_timeline_dialog',
    defaultCombo: 'mod+t',
    label: 'Open conversation timeline',
    description: 'Search and navigate within current conversation',
    customizable: true,
  },
  {
    id: 'open_right_sidebar',
    defaultCombo: 'mod+b',
    label: 'Open right sidebar',
    description: 'Open the right sidebar',
    customizable: true,
  },
  {
    id: 'cycle_session_folder',
    defaultCombo: 'mod+shift+f',
    label: 'Cycle session folder',
    description: 'Switch to the next session folder',
    customizable: true,
  },
  {
    id: 'cycle_draft_folder',
    defaultCombo: 'mod+shift+d',
    label: 'Cycle draft folder',
    description: 'Change the folder for the new session draft',
    customizable: true,
  },
  {
    id: 'switch_context_surface',
    defaultCombo: 'mod',
    label: 'Switch context panel surface',
    description: 'Hold the modifier and press a number to open or close the matching rail icon',
    customizable: true,
  },
  {
    id: 'new_chat',
    defaultCombo: 'mod+n',
    label: 'New session',
    description: 'Start a new session',
    customizable: true,
  },
  {
    id: 'new_mini_chat',
    defaultCombo: 'mod+alt+n',
    label: 'New Mini Chat window',
    description: 'Open a new Mini Chat draft window',
    customizable: true,
  },
  {
    id: 'submit_message',
    defaultCombo: 'mod+enter',
    label: 'Submit message',
    description: 'Submit the current message',
  },
  {
    id: 'clear_input',
    defaultCombo: 'escape',
    label: 'Clear input',
    description: 'Clear the input field',
  },
  {
    id: 'open_help',
    defaultCombo: 'mod+.',
    label: 'Open keyboard shortcuts',
    description: 'Show the keyboard shortcuts help',
    customizable: true,
  },
  {
    id: 'toggle_services_menu',
    defaultCombo: 'mod+shift+s',
    label: 'Toggle services menu',
    description: 'Open or close the services menu',
    customizable: true,
  },
  {
    id: 'cycle_theme',
    defaultCombo: 'mod+/',
    label: 'Cycle theme',
    description: 'Cycle between light, dark, and system theme',
    customizable: true,
  },
  {
    id: 'open_model_selector',
    defaultCombo: 'mod+shift+m',
    label: 'Open model selector',
    description: 'Open model selector while in chat',
    customizable: true,
  },
  {
    id: 'cycle_thinking_variant',
    defaultCombo: 'mod+shift+t',
    label: 'Cycle thinking',
    description: 'Cycle thinking while in chat',
    customizable: true,
  },
  {
    id: 'cycle_favorite_model_forward',
    defaultCombo: 'ctrl+]',
    label: 'Cycle favorite model forward',
    description: 'Cycle forward through starred models without opening the picker',
    customizable: true,
  },
  {
    id: 'cycle_favorite_model_backward',
    defaultCombo: 'ctrl+[',
    label: 'Cycle favorite model backward',
    description: 'Cycle backward through starred models without opening the picker',
    customizable: true,
  },
  {
    id: 'abort_run',
    defaultCombo: 'escape',
    label: 'Abort active run',
    description: 'Abort the currently running task (double press)',
  },
] as const;

export function normalizeCombo(combo: ShortcutCombo): ShortcutCombo {
  if (isUnassignedShortcut(combo)) {
    return UNASSIGNED_SHORTCUT;
  }

  const rawParts = combo
    .toLowerCase()
    .trim()
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);

  const modifiers = new Set<ShortcutModifier>();
  let key = '';

  for (const rawPart of rawParts) {
    const part = rawPart === ',' ? 'comma' : rawPart === '.' ? 'period' : rawPart;
    const modifier = MODIFIER_KEY_MAP[part];
    if (modifier) {
      modifiers.add(modifier);
      continue;
    }
    key = part;
  }

  const orderedModifiers = MODIFIER_PRIORITY.filter((modifier) => modifiers.has(modifier));
  return [...orderedModifiers, key].filter(Boolean).join('+');
}

function isValidShortcutCombo(combo: ShortcutCombo): boolean {
  if (isUnassignedShortcut(combo)) {
    return true;
  }

  const parsed = parseShortcut(combo);
  return parsed.key.trim().length > 0;
}

function parseShortcut(combo: ShortcutCombo): ParsedShortcut {
  if (isUnassignedShortcut(combo)) {
    return { modifiers: new Set<ShortcutModifier>(), key: UNASSIGNED_SHORTCUT };
  }

  const normalized = normalizeCombo(combo);
  const parts = normalized.split('+');
  const modifiers: Set<ShortcutModifier> = new Set();
  let key: ShortcutKey = '';

  for (const part of parts) {
    const modifier = MODIFIER_KEY_MAP[part];
    if (modifier) {
      modifiers.add(modifier);
    } else {
      key = part;
    }
  }

  return { modifiers, key };
}

export function formatShortcutForDisplay(combo: ShortcutCombo): string {
  if (isUnassignedShortcut(combo)) {
    return 'Unassigned';
  }

  const parsed = parseShortcut(combo);

  if (!parsed.key && parsed.modifiers.size === 0) {
    return 'Unassigned';
  }

  const parts: string[] = [];

  for (const modifier of MODIFIER_PRIORITY) {
    if (parsed.modifiers.has(modifier)) {
      parts.push(displayLabelForModifier(modifier));
    }
  }

  if (parsed.key) {
    const keyLabel = KEY_LABEL_MAP[parsed.key.toLowerCase()] || parsed.key.toUpperCase();
    parts.push(keyLabel);
  }

  return parts.join(' + ');
}

export function getShortcutAction(id: string): ShortcutAction | undefined {
  return SHORTCUT_ACTIONS.find((action) => action.id === id);
}

export function getCustomizableShortcutActions(): ReadonlyArray<ShortcutAction> {
  return SHORTCUT_ACTIONS.filter((action) => action.customizable === true);
}

export function getEffectiveShortcutCombo(
  actionId: string,
  overrides?: Record<string, ShortcutCombo>
): ShortcutCombo {
  const action = getShortcutAction(actionId);
  if (!action) {
    return '';
  }

  const override = overrides?.[actionId];
  if (typeof override === 'string') {
    if (override.trim().toLowerCase() === UNASSIGNED_SHORTCUT) {
      return '';
    }

    const normalized = normalizeCombo(override);
    if (isValidShortcutCombo(normalized)) {
      return normalized;
    }
  }

  return action.defaultCombo;
}

function canonicalConflictCombo(combo: ShortcutCombo): ShortcutCombo {
  const trimmed = combo.trim();
  if (!trimmed || isUnassignedShortcut(trimmed)) return '';
  const normalized = normalizeCombo(trimmed);
  if (!normalized || isUnassignedShortcut(normalized)) return '';
  if (isDesktopMac()) return normalized;
  const parsed = parseShortcut(normalized);
  const modifiers = new Set<ShortcutModifier>();
  for (const modifier of parsed.modifiers) {
    modifiers.add(modifier === 'ctrl' ? 'mod' : modifier);
  }
  const ordered = MODIFIER_PRIORITY.filter((modifier) => modifiers.has(modifier));
  return [...ordered, parsed.key].filter(Boolean).join('+');
}

/**
 * True when two assigned shortcuts trigger on the same keys on the current
 * runtime. On Windows/Linux (and web macOS) `ctrl` and `mod` overlap, while
 * on macOS Desktop `⌘` (`mod`) and `⌃` (`ctrl`) are distinct keys.
 */
export function combosConflict(left: ShortcutCombo, right: ShortcutCombo): boolean {
  const a = canonicalConflictCombo(left);
  const b = canonicalConflictCombo(right);
  return a !== '' && a === b;
}

export function isRiskyBrowserShortcut(combo: ShortcutCombo): boolean {
  if (!combo.trim() || isUnassignedShortcut(combo)) {
    return false;
  }

  const parsed = parseShortcut(combo);
  const key = parsed.key.toLowerCase();
  if (key === 'tab' && !parsed.modifiers.has('alt') && (parsed.modifiers.has('ctrl') || parsed.modifiers.has('mod'))) {
    return true;
  }

  if (!parsed.modifiers.has('mod')) {
    return false;
  }

  const dangerousPrimary = new Set(['w', 't', 'r', 'p', 's', 'f', 'l', 'n']);
  return dangerousPrimary.has(key) && !parsed.modifiers.has('shift') && !parsed.modifiers.has('alt');
}

const eventMatchesParsedModifiers = (
  event: KeyboardEvent | React.KeyboardEvent,
  parsed: ParsedShortcut,
): boolean => {
  const expectedMod = parsed.modifiers.has('mod');
  const expectedShift = parsed.modifiers.has('shift');
  const expectedAlt = parsed.modifiers.has('alt');
  const expectedCtrl = parsed.modifiers.has('ctrl');
  const isDesktopMac = isMacOS() && isDesktopShell();
  const isMac = isMacOS();

  const modMatches = isDesktopMac
    ? event.metaKey
    : isMac
      ? (event.metaKey || event.ctrlKey)
      : event.ctrlKey;

  if (expectedMod && !modMatches) return false;
  if (!expectedMod && event.metaKey) return false;
  if (expectedShift !== event.shiftKey) return false;
  if (expectedAlt !== event.altKey) return false;

  if (expectedCtrl) return event.ctrlKey;
  const ctrlUsedAsMod = expectedMod && !isDesktopMac && event.ctrlKey;
  return !event.ctrlKey || ctrlUsedAsMod;
};

export function eventMatchesShortcut(
  event: KeyboardEvent | React.KeyboardEvent,
  shortcut: ShortcutAction | ShortcutCombo
): boolean {
  const combo = typeof shortcut === 'string' ? shortcut : shortcut.defaultCombo;
  if (!combo.trim() || isUnassignedShortcut(combo)) {
    return false;
  }

  const parsed = parseShortcut(combo);
  if (!parsed.key) {
    return false;
  }

  if (!eventMatchesParsedModifiers(event, parsed)) {
    return false;
  }

  const eventKey = keyToShortcutToken(resolveEventKey(event));
  const expectedKey = keyToShortcutToken(parsed.key);

  return eventKey === expectedKey;
}

export function getModifierLabel(): string {
  return isMacOS() && isDesktopShell() ? '⌘' : 'Ctrl';
}

/**
 * Resolves the configurable prefix for chord-style shortcuts such as
 * "switch context panel surface", where a trailing digit key completes the
 * combo. Unlike getEffectiveShortcutCombo, modifier-only overrides (e.g. the
 * bare `mod` primary key) are honored so the prefix can omit a primary key.
 * Returns UNASSIGNED_SHORTCUT when the user explicitly unassigned the prefix.
 */
export function getEffectiveShortcutPrefix(
  actionId: string,
  overrides?: Record<string, ShortcutCombo>,
): ShortcutCombo {
  const action = getShortcutAction(actionId);
  if (!action) {
    return '';
  }

  const override = overrides?.[actionId];
  if (typeof override === 'string' && override.trim() !== '') {
    const normalized = normalizeCombo(override);
    if (normalized === UNASSIGNED_SHORTCUT) {
      return UNASSIGNED_SHORTCUT;
    }
    if (normalized) {
      const parsed = parseShortcut(normalized);
      if (parsed.modifiers.size > 0 || parsed.key) {
        return normalized;
      }
    }
  }

  return action.defaultCombo;
}

/**
 * True when the physical keys required to "arm" a prefix combo are currently
 * held. For modifiers with multiple aliases (e.g. `mod` on web macOS), at
 * least one alias must be held.
 */
export function isShortcutPrefixHeld(prefixCombo: ShortcutCombo, heldKeys: ReadonlySet<string>): boolean {
  if (!prefixCombo.trim() || isUnassignedShortcut(prefixCombo)) {
    return false;
  }

  const parsed = parseShortcut(prefixCombo);
  if (parsed.modifiers.size === 0 && !parsed.key) {
    return false;
  }

  for (const modifier of parsed.modifiers) {
    const aliases = modifierKeyAliases(modifier);
    if (!aliases.some((alias) => heldKeys.has(alias))) {
      return false;
    }
  }

  if (parsed.key && !heldKeys.has(parsed.key.toLowerCase())) {
    return false;
  }

  return true;
}

/**
 * Matches an activating keydown (the caller checks the event's own key, e.g. a
 * digit) against a chord prefix: the event's modifier state must match the
 * prefix's modifiers, and when the prefix has a primary key that key must
 * currently be held.
 */
export function eventMatchesShortcutPrefix(
  event: KeyboardEvent | React.KeyboardEvent,
  prefixCombo: ShortcutCombo,
  heldKeys?: ReadonlySet<string>,
): boolean {
  if (!prefixCombo.trim() || isUnassignedShortcut(prefixCombo)) {
    return false;
  }

  const parsed = parseShortcut(prefixCombo);
  if (parsed.modifiers.size === 0 && !parsed.key) {
    return false;
  }

  if (!eventMatchesParsedModifiers(event, parsed)) {
    return false;
  }

  if (parsed.key && (!heldKeys || !heldKeys.has(parsed.key.toLowerCase()))) {
    return false;
  }

  return true;
}
