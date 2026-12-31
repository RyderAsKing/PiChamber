import { describe, expect, test } from 'bun:test';
import { getTerminalFocusOwner, isTerminalEventTarget, keepsEscape } from './terminalFocus';

describe('terminal focus ownership', () => {
  test('finds connected terminal ancestors and rejects detached renderer inputs', () => {
    const originalElement = globalThis.Element;
    class TestElement {
      isConnected = true;
      dataset = { terminalOwner: 'main' };
      closest() { return this; }
    }
    Object.defineProperty(globalThis, 'Element', { configurable: true, value: TestElement });
    try {
      const input = new TestElement() as unknown as Element;
      expect(getTerminalFocusOwner(input)).toBe('main');
      expect(isTerminalEventTarget(input)).toBe(true);
      (input as unknown as TestElement).isConnected = false;
      expect(getTerminalFocusOwner(input)).toBeNull();
    } finally {
      Object.defineProperty(globalThis, 'Element', { configurable: true, value: originalElement });
    }
  });
});

describe('keepsEscape', () => {
  test('the terminal always keeps Escape; the editor only with the Vim keymap', () => {
    const originalElement = globalThis.Element;
    class TestElement {
      isConnected = true;
      dataset = { terminalOwner: 'main' };
      ownerDocument: { querySelector: (selector: string) => unknown } | null = null;
      constructor(private readonly inside: string, openSelector?: string) {
        if (openSelector) {
          this.ownerDocument = {
            querySelector: (selector: string) => (selector.includes(openSelector) ? {} : null),
          };
        }
      }
      closest(selector: string) {
        return selector.split(',').map((part) => part.trim()).includes(this.inside) ? this : null;
      }
    }
    Object.defineProperty(globalThis, 'Element', { configurable: true, value: TestElement });
    try {
      const at = (selector: string, openSelector?: string) => new TestElement(selector, openSelector) as unknown as Element;
      expect(keepsEscape(at('[data-terminal-owner]'), 'default')).toBe(true);
      expect(keepsEscape(at('.cm-editor'), 'vim')).toBe(true);
      expect(keepsEscape(at('.cm-editor'), 'default')).toBe(false);
      expect(keepsEscape(at('.panel-header'), 'vim')).toBe(false);
      expect(keepsEscape(at('[role="menu"]'), 'default')).toBe(true);
      expect(keepsEscape(at('[data-slot="dropdown-menu-content"]'), 'default')).toBe(true);
      expect(keepsEscape(at('[data-slot="dropdown-menu-sub-content"]'), 'default')).toBe(true);
      expect(keepsEscape(at('[data-slot="dialog-content"]'), 'default')).toBe(true);
      expect(keepsEscape(at('[data-slot="dialog-overlay"]'), 'default')).toBe(true);
      expect(keepsEscape(at('.panel-header', 'dropdown-menu-content'), 'default')).toBe(true);
      expect(keepsEscape(at('.panel-header', 'dialog-content'), 'default')).toBe(true);
      expect(keepsEscape(null, 'vim')).toBe(false);
    } finally {
      Object.defineProperty(globalThis, 'Element', { configurable: true, value: originalElement });
    }
  });
});
