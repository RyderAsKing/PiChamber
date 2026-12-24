import { mount, settle } from '@/test-kit/page';
import type { PageElement } from '@/test-kit/dom';
import { expect, test } from 'bun:test';

import { createMermaidViewerRegistry, getMermaidViewerController, shouldRefreshMermaidViewers } from './mermaidViewer';

/** A 400 by 200 diagram in a square of 300 pixels, so it is fitted with room above and below. */
const diagram = async (svg: Record<string, string> = { viewBox: '0 0 400 200' }) => {
  const draw = (size: Record<string, string>) => (
    <div data-markdown="mermaid-block" data-md-source={size.viewBox?.replaceAll(',', ' ')}><div data-markdown="mermaid-viewport"><div data-markdown="mermaid" data-md-original-svg={JSON.stringify(size)}>
      <svg {...size} /><button>Copy</button>
    </div></div></div>
  );
  const page = await mount(draw(svg));
  const [viewport] = page.select('[data-markdown=mermaid-viewport]') as [PageElement];
  Object.assign(viewport, { offsetWidth: 300, offsetHeight: 300 });
  const viewers = createMermaidViewerRegistry(page.container as unknown as HTMLElement);
  const block = () => page.select('[data-markdown=mermaid-block]')[0]!;
  return {
    ...page, viewport, viewers, block,
    redraw: (size: Record<string, string>) => page.render(draw(size)),
    controls: () => getMermaidViewerController(block() as unknown as Element),
    shown: () => page.select('svg')[0]!.getAttribute('viewBox'),
    pointer: (type: string, clientX: number, clientY: number, init = {}) => page.fire(viewport, `pointer${type}`, { pointerId: 1, clientX, clientY, ...init }),
  };
};

test.each([
  ['from its view box', { viewBox: '10 20 400 200', width: '9' }, '10 -80 400 400'],
  ['from its size', { width: '4e2', height: '200px' }, '0 -100 400 400'],
  ['taller than wide', { viewBox: '0,0,100,300' }, '-100 0 300 300'],
  ['without noise in the numbers', { viewBox: '0.33333333 0 300 300' }, '0.333333 0 300 300'],
])('a diagram is fitted whole, %s', async (_, svg, box) => {
  expect((await diagram(svg)).shown()).toBe(box);
});

test.each([
  ['a size in percent', { width: '100%', height: '200' }],
  ['no size', {}],
  ['an empty view box', { viewBox: '0 0 0 200' }],
])('a diagram with %s is left as it is', async (_, svg: Record<string, string>) => {
  const page = await diagram(svg);
  expect(page.controls()).toBeNull();
  expect(page.shown()).toBe(svg.viewBox ?? null);
});

test('zooms to the middle by button, within limits, and fits again', async () => {
  const { controls, shown } = await diagram();
  controls()!.zoomIn();
  expect(shown()).toBe('40 -60 320 320');
  controls()!.zoomOut();
  expect(shown()).toBe('0 -100 400 400');
  for (let step = 0; step < 20; step += 1) controls()!.zoomOut();
  expect(shown()).toBe('-200 -300 800 800');
  for (let step = 0; step < 40; step += 1) controls()!.zoomIn();
  expect(shown()).toMatch(/ 33\.33333\d 33\.33333\d$/);
  controls()!.fit();
  expect(shown()).toBe('0 -100 400 400');
});

test('zooms with Ctrl and the wheel around the pointer; a plain wheel scrolls the page', async () => {
  const { fire, viewport, shown } = await diagram();
  const wheel = (init: Record<string, unknown>) => fire(viewport, 'wheel', { clientX: 75, clientY: 150, deltaY: -1000, ...init });
  await wheel({});
  expect(shown()).toBe('0 -100 400 400');
  await wheel({ ctrlKey: true });
  // The point under the pointer, a quarter in and half way down, stays there.
  const [x, y, width, height] = shown()!.split(' ').map(Number) as [number, number, number, number];
  expect(width).toBeLessThan(100);
  expect([x + width / 4, y + height / 2].map(Math.round)).toEqual([100, 100]);
});

test('drags with the main button, and only a real drag swallows the click after it', async () => {
  const { block, pointer, shown, fire, find } = await diagram();
  const marks = () => ['panning', 'suppress-click'].filter((mark) => block().hasAttribute(`data-mermaid-${mark}`));
  await pointer('down', 10, 10);
  await pointer('move', 12, 11);
  expect(marks()).toEqual(['panning']);
  await pointer('move', 40, 10);
  await pointer('move', 99, 99, { pointerId: 2 });
  expect(shown()).toBe('-40 -100 400 400');
  await pointer('up', 40, 10);
  expect(marks()).toEqual(['suppress-click']);
  await settle(420);
  expect(marks()).toEqual([]);

  await pointer('move', 80, 10);
  await pointer('down', 10, 10, { button: 2 });
  await fire(find('Copy'), 'pointerdown', { pointerId: 1 });
  expect(marks()).toEqual([]);
  expect(shown()).toBe('-40 -100 400 400');
});

test('follows the diagrams on the page: new colours keep the view, a changed one is fitted anew, a removed one lets go', async () => {
  const page = await diagram();
  const first = page.controls();
  first!.zoomIn();
  page.viewers.refresh();
  expect(page.controls()).toBe(first);
  await page.redraw({ viewBox: '0,0,400,200' });
  page.viewers.refresh();
  expect(page.controls()).not.toBe(first);
  expect(page.shown()).toBe('40 -60 320 320');
  await page.fire(window as never, 'resize');
  expect(page.shown()).toBe('40 -60 320 320');
  page.controls()!.fit();
  expect(page.shown()).toBe('0 -100 400 400');
  await page.redraw({ viewBox: '0 0 600 600' });
  page.viewers.refresh();
  expect(page.controls()).not.toBe(first);
  expect(page.shown()).toBe('0 0 600 600');
  expect(shouldRefreshMermaidViewers(page.container as unknown as HTMLElement)).toBe(true);
  page.viewers.cleanup();
  expect(page.controls()).toBeNull();
  expect(['wheel', 'pointerdown', 'pointermove', 'pointerup'].map((type) => page.viewport.listenerCount(type))).toEqual([0, 0, 0, 0]);
  await page.render(<p>Text</p>);
  expect(shouldRefreshMermaidViewers(page.container as unknown as HTMLElement)).toBe(false);
});
