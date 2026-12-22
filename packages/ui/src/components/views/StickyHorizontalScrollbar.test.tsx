import { mount, setGlobal, settle } from '@/test-kit/page';
import { expect, test } from 'bun:test';
import React from 'react';
import { StickyHorizontalScrollbar } from './StickyHorizontalScrollbar';

/** The page's own never reports; this one lets a test say that the diff was drawn again. */
const watchers = new Set<() => void>();
setGlobal('MutationObserver', class {
  constructor(private readonly report: () => void) {}
  observe() { watchers.add(this.report); }
  disconnect() { watchers.delete(this.report); }
});

/** Puts one rendered diff in the page, a side per pair of content and visible width. */
const render = (host: HTMLElement, ...sides: Array<[content: number, visible: number]>) => {
  const [container, root] = [document.createElement('diffs-container'), document.createElement('div')];
  Object.defineProperty(container, 'shadowRoot', { value: root });
  const codes = sides.map(([scrollWidth, clientWidth]) => {
    const code = Object.assign(document.createElement('div'), { scrollWidth, clientWidth });
    code.setAttribute('data-code', '');
    root.appendChild(code);
    return code as unknown as HTMLElement;
  });
  host.replaceChildren(container);
  return codes;
};

const open = async (...sides: Array<[content: number, visible: number]>) => {
  const host = document.createElement('div');
  const hostRef = { current: host };
  let codes = render(host, ...sides);
  const page = await mount(<StickyHorizontalScrollbar hostRef={hostRef} enabled />);
  const bar = page.find('Scroll code horizontally') as unknown as HTMLElement;
  const scroll = (element: HTMLElement, left: number) => settle(() => { element.scrollLeft = left; element.dispatchEvent(new Event('scroll')); });
  return {
    page, bar, scroll, hostRef,
    at: () => [bar, ...codes].map((element) => element.scrollLeft),
    shown: () => bar.style.display !== 'none',
    range: () => (bar.children[0] as HTMLElement).style.width,
    codes: () => codes,
    /** The diff draws again: other elements, maybe of another width. */
    redraw: (...next: Array<[number, number]>) => settle(() => { codes = render(host, ...next); watchers.forEach((report) => report()); }),
  };
};

test('one bar moves both sides, and either side moves it', async () => {
  const view = await open([1200, 400], [1000, 400]);
  expect([view.shown(), view.range()]).toEqual([true, '800px']);
  await view.scroll(view.bar, 200);
  expect(view.at()).toEqual([200, 200, 200]);
  await view.scroll(view.codes()[1]!, 64);
  expect(view.at()).toEqual([64, 64, 64]);
});

test('hides when the code fits', async () => {
  expect((await open([401, 400])).shown()).toBe(false);
  expect((await open()).shown()).toBe(false);
});

test('follows a diff that is drawn again, and lets go of the old one', async () => {
  const view = await open([1200, 400]);
  const [old] = view.codes();
  await view.redraw([900, 400]);
  await settle(20);
  expect(view.range()).toBe('500px');
  await view.scroll(view.bar, 77);
  expect([view.at(), old!.scrollLeft]).toEqual([[77, 77], 0]);
  await view.scroll(old!, 5);
  expect(view.at()).toEqual([77, 77]);
  await view.redraw([300, 400]);
  await settle(20);
  expect(view.shown()).toBe(false);
});

test('is not there when lines wrap', async () => {
  const view = await open([1200, 400]);
  await view.page.render(<StickyHorizontalScrollbar hostRef={view.hostRef} enabled={false} />);
  expect(view.page.has('Scroll code horizontally')).toBe(false);
});
