import { mount } from '@/test-kit/page';
import { afterEach, describe, expect, test } from 'bun:test';
import { getTerminalFocusOwner, isTerminalEventTarget, keepsEscape } from './terminalFocus';

let page: Awaited<ReturnType<typeof mount>> | undefined;
afterEach(async () => {
  await page?.unmount();
  page = undefined;
});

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
  test('the terminal always keeps Escape; the editor only with the Vim keymap', async () => {
    page = await mount(<>
      <div data-terminal-owner="main"><button>Terminal</button></div>
      <div className="cm-editor"><button>Editor</button></div>
    </>);
    const keeps = (name: string, keymap: string) => keepsEscape(page?.find(name) as never, keymap);
    expect([keeps('Terminal', 'default'), keeps('Editor', 'vim'), keeps('Editor', 'default')]).toEqual([true, true, false]);
  });

  test.each([
    ['a menu', <div data-slot="dropdown-menu-content" data-open="" />, true],
    ['a popover or dialog', <div role="dialog" data-open="" />, true],
    ['a closing dialog', <div role="dialog" data-closed="" />, false],
    ['a drawer', <div role="dialog" aria-modal="true" />, false],
    ['a list that is always there', <div role="listbox" />, false],
  ])('%s on the page decides who gets Escape', async (_name, popup, keeps) => {
    page = await mount(<><button>Here</button>{popup}</>);
    expect(keepsEscape(page.find('Here') as never, 'vim')).toBe(keeps);
  });
});
