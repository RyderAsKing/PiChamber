import { describe, expect, test } from 'bun:test';

import {
  comboFromKeyEvent,
  combosConflict,
  eventMatchesShortcut,
  eventMatchesShortcutPrefix,
  formatShortcutForDisplay,
  getEffectiveShortcutPrefix,
  isRiskyBrowserShortcut,
  isShortcutPrefixHeld,
  UNASSIGNED_SHORTCUT,
} from './shortcuts';

describe('getEffectiveShortcutPrefix', () => {
  test('falls back to the action default (bare mod) when unset', () => {
    expect(getEffectiveShortcutPrefix('switch_context_surface', {})).toBe('mod');
  });

  test('honors modifier + key overrides', () => {
    expect(getEffectiveShortcutPrefix('switch_context_surface', { switch_context_surface: 'mod+p' })).toBe('mod+p');
  });

  test('honors modifier-only overrides', () => {
    expect(getEffectiveShortcutPrefix('switch_context_surface', { switch_context_surface: 'shift' })).toBe('shift');
  });

  test('returns UNASSIGNED for an explicit unassignment', () => {
    expect(
      getEffectiveShortcutPrefix('switch_context_surface', { switch_context_surface: UNASSIGNED_SHORTCUT }),
    ).toBe(UNASSIGNED_SHORTCUT);
  });

  test('returns empty string for an unknown action', () => {
    expect(getEffectiveShortcutPrefix('does_not_exist', {})).toBe('');
  });
});

describe('isShortcutPrefixHeld', () => {
  test('false for an unassigned prefix', () => {
    expect(isShortcutPrefixHeld(UNASSIGNED_SHORTCUT, new Set(['control']))).toBe(false);
  });

  test('requires the prefix primary key to be held', () => {
    expect(isShortcutPrefixHeld('mod+p', new Set(['control']))).toBe(false);
    expect(isShortcutPrefixHeld('mod+p', new Set(['control', 'p']))).toBe(true);
  });

  test('requires every prefix modifier to be held', () => {
    expect(isShortcutPrefixHeld('mod+shift', new Set(['control']))).toBe(false);
    expect(isShortcutPrefixHeld('mod+shift', new Set(['control', 'shift']))).toBe(true);
  });
});

const keydown = (key: string, mods: { meta?: boolean; ctrl?: boolean; shift?: boolean; alt?: boolean }): KeyboardEvent =>
  ({
    key,
    metaKey: mods.meta ?? false,
    ctrlKey: mods.ctrl ?? false,
    shiftKey: mods.shift ?? false,
    altKey: mods.alt ?? false,
  }) as KeyboardEvent;

describe('eventMatchesShortcutPrefix', () => {
  test('matches a bare mod prefix when the primary modifier is held', () => {
    expect(eventMatchesShortcutPrefix(keydown('1', { ctrl: true }), 'mod')).toBe(true);
  });

  test('rejects a bare mod prefix without the primary modifier', () => {
    expect(eventMatchesShortcutPrefix(keydown('1', {}), 'mod')).toBe(false);
  });

  test('rejects when the event carries modifiers the prefix does not expect', () => {
    expect(eventMatchesShortcutPrefix(keydown('1', { ctrl: true, shift: true }), 'mod')).toBe(false);
  });

  test('requires the prefix primary key to be held at match time', () => {
    expect(eventMatchesShortcutPrefix(keydown('1', { ctrl: true }), 'mod+p', new Set(['control']))).toBe(false);
    expect(eventMatchesShortcutPrefix(keydown('1', { ctrl: true }), 'mod+p', new Set(['control', 'p']))).toBe(true);
  });

  test('false for an unassigned prefix', () => {
    expect(eventMatchesShortcutPrefix(keydown('1', { ctrl: true }), UNASSIGNED_SHORTCUT)).toBe(false);
  });
});

const withPlatform = (
  { userAgent, electron }: { userAgent: string; electron: boolean },
  run: () => void,
) => {
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent }, configurable: true });
  Object.defineProperty(globalThis, 'window', {
    value: electron ? { __PICHAMBER_ELECTRON__: { runtime: 'electron' } } : {},
    configurable: true,
  });
  try {
    run();
  } finally {
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
    else delete (globalThis as Record<string, unknown>).navigator;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete (globalThis as Record<string, unknown>).window;
  }
};

const keyEvent = (
  key: string,
  mods: { meta?: boolean; ctrl?: boolean; shift?: boolean; alt?: boolean; code?: string } = {},
): KeyboardEvent =>
  ({
    key,
    code: mods.code ?? '',
    metaKey: mods.meta ?? false,
    ctrlKey: mods.ctrl ?? false,
    shiftKey: mods.shift ?? false,
    altKey: mods.alt ?? false,
  }) as KeyboardEvent;

describe('comboFromKeyEvent & cross-platform round-trip', () => {
  test('macOS Desktop keeps Control distinct from Command and resolves Option symbol keys by code', () => {
    withPlatform({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', electron: true }, () => {
      const ctrlTab = keyEvent('Tab', { ctrl: true, code: 'Tab' });
      const ctrlTabCombo = comboFromKeyEvent(ctrlTab);
      expect(ctrlTabCombo).toBe('ctrl+tab');
      expect(formatShortcutForDisplay(ctrlTabCombo!)).toBe('⌃ + Tab');
      expect(eventMatchesShortcut(ctrlTab, ctrlTabCombo!)).toBe(true);
      expect(eventMatchesShortcut(keyEvent('Tab', { meta: true, code: 'Tab' }), ctrlTabCombo!)).toBe(false);

      const cmdP = keyEvent('p', { meta: true, code: 'KeyP' });
      const cmdPCombo = comboFromKeyEvent(cmdP);
      expect(cmdPCombo).toBe('mod+p');
      expect(formatShortcutForDisplay(cmdPCombo!)).toBe('⌘ + P');
      expect(eventMatchesShortcut(cmdP, cmdPCombo!)).toBe(true);

      const optJ = keyEvent('∆', { alt: true, code: 'KeyJ' });
      const optJCombo = comboFromKeyEvent(optJ);
      expect(optJCombo).toBe('alt+j');
      expect(eventMatchesShortcut(optJ, optJCombo!)).toBe(true);

      expect(comboFromKeyEvent(keyEvent('Control', { ctrl: true }), { modifiersAlone: true })).toBe('ctrl');
      expect(comboFromKeyEvent(keyEvent('Meta', { meta: true }), { modifiersAlone: true })).toBe('mod');
    });
  });

  test('Windows/Linux folds Ctrl into mod for normal keys, keeps Ctrl+Tab literal for cross-OS sync, and ignores bare Tab', () => {
    withPlatform({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', electron: true }, () => {
      const ctrlP = keyEvent('p', { ctrl: true, code: 'KeyP' });
      expect(comboFromKeyEvent(ctrlP)).toBe('mod+p');

      const ctrlShiftTab = keyEvent('Tab', { ctrl: true, shift: true, code: 'Tab' });
      const combo = comboFromKeyEvent(ctrlShiftTab);
      expect(combo).toBe('ctrl+shift+tab');
      expect(formatShortcutForDisplay(combo!)).toBe('Ctrl + Shift + Tab');
      expect(eventMatchesShortcut(ctrlShiftTab, combo!)).toBe(true);
      expect(combosConflict(combo!, 'mod+shift+tab')).toBe(true);
      expect(comboFromKeyEvent(keyEvent('Tab', {}))).toBeNull();
      expect(comboFromKeyEvent(keyEvent('Tab', { shift: true }))).toBeNull();
    });

    withPlatform({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', electron: true }, () => {
      expect(formatShortcutForDisplay('ctrl+shift+tab')).toBe('⌃ + ⇧ + Tab');
      expect(eventMatchesShortcut(keyEvent('Tab', { ctrl: true, shift: true, code: 'Tab' }), 'ctrl+shift+tab')).toBe(true);
      expect(eventMatchesShortcut(keyEvent('Tab', { meta: true, shift: true, code: 'Tab' }), 'ctrl+shift+tab')).toBe(false);
    });
  });

  test('empty and unassigned shortcuts never match events or prefixes', () => {
    for (const empty of ['', '   ', UNASSIGNED_SHORTCUT]) {
      expect(eventMatchesShortcut(keyEvent(''), empty)).toBe(false);
      expect(eventMatchesShortcut(keyEvent('p', { ctrl: true }), empty)).toBe(false);
      expect(isShortcutPrefixHeld(empty, new Set(['control']))).toBe(false);
      expect(eventMatchesShortcutPrefix(keydown('1', { ctrl: true }), empty)).toBe(false);
      expect(isRiskyBrowserShortcut(empty)).toBe(false);
    }
  });
});

describe('combosConflict', () => {
  test('treats ctrl and mod as conflicting on Windows/Linux, distinct on macOS Desktop, and never conflicts unassigned', () => {
    withPlatform({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', electron: true }, () => {
      expect(combosConflict('mod+[', 'ctrl+[')).toBe(true);
      expect(combosConflict('mod+p', 'mod+shift+p')).toBe(false);
      expect(combosConflict(UNASSIGNED_SHORTCUT, UNASSIGNED_SHORTCUT)).toBe(false);
      expect(combosConflict('', '')).toBe(false);
    });

    withPlatform({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', electron: true }, () => {
      expect(combosConflict('mod+[', 'ctrl+[')).toBe(false);
      expect(combosConflict('ctrl+[', 'ctrl+[')).toBe(true);
      expect(combosConflict('mod+tab', 'ctrl+tab')).toBe(false);
    });
  });
});

describe('isRiskyBrowserShortcut', () => {
  test.each([
    ['ctrl+tab', true],
    ['ctrl+shift+tab', true],
    ['mod+tab', true],
    ['mod+shift+tab', true],
    ['mod+p', true],
    ['mod+w', true],
    ['mod+shift+p', false],
    ['mod+alt+tab', false],
    ['alt+tab', false],
    ['alt+arrowup', false],
    [UNASSIGNED_SHORTCUT, false],
  ] as const)('%s -> %s', (combo, expected) => {
    expect(isRiskyBrowserShortcut(combo)).toBe(expected);
  });
});
