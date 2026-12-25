import { page as document, PageElement, PageNode } from './dom';
import { afterEach } from 'bun:test';
import { act, StrictMode, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';

export { act };
export { setGlobal } from './dom';

// React DOM decides once, as it loads, whether there is a browser. Bun loads it
// ahead of the page above unless it is imported this way.
const { createRoot } = await import('react-dom/client');

const open = new Set<Root>();

afterEach(async () => {
  for (const root of [...open]) await act(async () => root.unmount());
  open.clear();
  document.body.replaceChildren();
  document.activeElement = document.body;
});

/** Does the work given, or waits that long, then lets promises, timers, and the renders they cause finish. */
export const settle = async <T,>(work: number | (() => T | Promise<T>) = 0): Promise<T> => {
  let result: T | undefined;
  await act(async () => {
    if (typeof work === 'function') result = await work();
    await new Promise((resolve) => setTimeout(resolve, typeof work === 'number' ? work : 0));
  });
  return result as T;
};

/** Waits for work of several steps, however slow the machine. Gives up quietly: the test's own check says what is missing. */
export const until = async (done: () => boolean) => {
  for (let tries = 0; tries < 300 && !done(); tries += 1) await settle(5);
};

const named = (element: PageElement, name: string) =>
  [element.getAttribute('aria-label'), element.getAttribute('title'), element.getAttribute('placeholder'), element.getAttribute('data-testid')]
    .includes(name);

const controls = ['button', 'input', 'textarea', 'select', 'a',
  ...['button', 'checkbox', 'combobox', 'menuitem', 'option', 'radio', 'switch', 'tab', 'textbox'].map((role) => `[role=${role}]`)].join();

const ownText = (element: PageElement) =>
  element.childNodes.map((child) => (child.nodeType === 3 ? child.nodeValue : '')).join('').trim();

/** The page as a person or a screen reader would address it. */
const screen = (scope: PageNode) => {
  const all = (name: string) => {
    const elements = scope.descendants();
    const labelled = elements.filter((element) => named(element, name));
    const withText = elements.filter((element) => [ownText(element), element.textContent.trim()].includes(name));
    const fields = withText.map((element) => element.getAttribute('for'))
      .flatMap((id) => (id ? elements.filter((element) => element.getAttribute('id') === id) : []));
    const pressable = [...labelled, ...fields, ...withText].filter((element) => element.matches(controls));
    if (pressable.length > 0) return [...new Set(pressable)];
    return labelled.length > 0 ? labelled : withText.slice(-1);
  };
  const find = (name: string): PageElement => {
    const [element] = all(name);
    if (!element) throw new Error(`Nothing on the page is named "${name}". It says: ${scope.textContent.slice(0, 400)}`);
    return element;
  };
  const fire = (target: string | PageElement, type: string, init: Record<string, unknown> = {}) => act(async () => {
    const element = typeof target === 'string' ? find(target) : target;
    element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init }) as Event);
  });
  return {
    /** Every element with this label, title, placeholder, test id, or exact text. */
    all,
    find,
    has: (name: string) => all(name).length > 0,
    select: (selector: string) => scope.descendants().filter((element) => element.matches(selector)),
    text: () => scope.textContent,
    /** Each piece of text on the page, top to bottom. */
    lines: () => scope.descendants()
      .filter((element) => element.style.display !== 'none' && !element.matches('style'))
      .map(ownText)
      .filter(Boolean),
    fire,
    click: (target: string | PageElement) => act(async () => {
      (typeof target === 'string' ? find(target) : target).click();
    }),
    /** Opens this list and taps the option. */
    pick: async (target: string | PageElement, option: string) => {
      await act(async () => (typeof target === 'string' ? find(target) : target).click());
      await settle();
      await fire(screen(document).find(option), 'pointerdown', { pointerType: 'touch' });
      await act(async () => screen(document).find(option).click());
    },
    press: (target: string | PageElement, key: string, init: Record<string, unknown> = {}) =>
      fire(target, 'keydown', { key, ...init }),
    type: (target: string | PageElement, value: string) => act(async () => {
      const element = typeof target === 'string' ? find(target) : target;
      element.focus();
      // The prototype's setter, so React notices the change as it does a person's.
      Object.getOwnPropertyDescriptor(PageElement.prototype, 'value')?.set?.call(element, value);
      element.dispatchEvent(new Event('input', { bubbles: true }));
    }),
  };
};

/** The whole document, for menus and dialogs that render outside the mounted element. */
export const wholePage = screen(document);

/** Renders into a fresh element on the page. Unmounts by itself after the test. */
export const mount = async (element: ReactNode) => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  open.add(root);
  const render = (next: ReactNode) => act(async () => root.render(next));
  await render(element);
  return {
    ...screen(container),
    container,
    render,
    unmount: () => {
      open.delete(root);
      return act(async () => root.unmount());
    },
  };
};

/** Runs a hook in a component. `current` is what it returned last. */
export const mountHook = async <Props, Result>(
  hook: (props: Props) => Result,
  initial: Props,
  { strict = false } = {},
) => {
  let props = initial;
  const result = { current: undefined as Result, renders: 0 };
  const Hook = ({ value }: { value: Props }) => {
    result.current = hook(value);
    result.renders += 1;
    return null;
  };
  const element = () => (strict ? <StrictMode><Hook value={props} /></StrictMode> : <Hook value={props} />);
  const { render, unmount } = await mount(element());
  return Object.assign(result, {
    unmount,
    /** Renders again, with these props changed. */
    rerender: (changed: Partial<Props> = {}) => {
      props = { ...props, ...changed };
      return render(element());
    },
  });
};

export const deferred = <T = void,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
};
