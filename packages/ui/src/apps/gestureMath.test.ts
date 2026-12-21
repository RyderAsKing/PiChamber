import { expect, test } from 'bun:test';
import { PageElement } from '@/test-kit/dom';
import { getDrawerProgress, getDrawerTransform, getEdgeProgress, isSwipeExcludedTarget, shouldCloseFromDrawerGesture, shouldSettleOpenForEdge } from './gestureMath';

/** Every case is written for the left side; the right side must mirror it. */
const sides = [['left', 1], ['right', -1]] as const;

test.each(sides)('an open %s drawer follows the finger, no further than its own width', (side, sign) => {
  const at = (dx: number) => getDrawerProgress(side, dx * sign, 300);
  expect([50, 0, -150, -300, -400].map(at)).toEqual([1, 1, 0.5, 0, 0]);
  expect([50, 0, -150, -300, -400].map((dx) => getEdgeProgress(side, true, dx * sign, 300))).toEqual([1, 1, 0.5, 0, 0]);
  expect([-10, 0, 150, 300, 400].map((dx) => getEdgeProgress(side, false, dx * sign, 300))).toEqual([0, 0, 0.5, 1, 1]);
  expect([1, 0.5, 0].map((progress) => getDrawerTransform(side, progress)))
    .toEqual(['none', `translateX(${-50 * sign}%)`, `translateX(${-100 * sign}%)`]);
});

test.each([
  ['a fast swipe shut, though barely moved', { dx: -30, dt: 100 }, true],
  ['a fast swipe open, though mostly shut', { dx: 50, dt: 100, progress: 0.1 }, false],
  ['a slow drag past the settling point', { dx: -200, dt: 2000, progress: 0.37 }, true],
  ['a slow drag short of it', { dx: -180, dt: 2000, progress: 0.38 }, false],
  ['a second finger or a cancelled touch', { dx: -200, dt: 100, progress: 0.1, cancelled: true }, false],
  ['a flick too quick to drag', { dx: -48, isDragging: false }, true],
  ['a flick too short', { dx: -47, isDragging: false }, false],
  ['a flick more down than across', { dx: -60, dy: 73, isDragging: false }, false],
  ['a flick the wrong way', { dx: 60, isDragging: false }, false],
])('whether the drawer closes after %s', (_gesture, { dx, ...rest }, closes) => {
  for (const [side, sign] of sides) {
    const gesture = { side, dx: dx * sign, dy: 0, dt: 200, progress: 0.9, isDragging: true, cancelled: false, ...rest };
    expect(shouldCloseFromDrawerGesture(gesture)).toBe(closes);
  }
});

test.each([
  ['a fast swipe inwards', { dx: 100, dt: 100, progress: 0.2 }, true],
  ['a fast swipe back out', { dx: -100, dt: 100, progress: 0.9 }, false],
  ['a slow drag past the settling point', { dx: 100, dt: 2000, progress: 0.39 }, true],
  ['a slow drag short of it', { dx: 100, dt: 2000, progress: 0.38 }, false],
])('whether a panel settles open after %s', (_gesture, { dx, ...rest }, opens) => {
  for (const [side, sign] of sides) for (const isOpenAtStart of [true, false]) {
    expect(shouldSettleOpenForEdge({ side, isOpenAtStart, dx: dx * sign, ...rest })).toBe(opens);
  }
});

test.each([
  ['plain text', 'p', {}, false, false],
  ['a button', 'button', {}, true, false],
  ['a marked area', 'div', { 'data-no-drawer-swipe': '' }, true, true],
  ['a list that scrolls sideways', 'div', { overflowX: 'auto', scrollWidth: 500 }, true, true],
  ['a list that fits', 'div', { overflowX: 'auto' }, false, false],
  ['cut-off content that does not scroll', 'div', { overflowX: 'hidden', scrollWidth: 500 }, false, false],
])('a swipe that starts on %s', (_place, tag, { overflowX, scrollWidth, ...attributes }: Record<string, string | number>, onPage, onDrawer) => {
  const [root, place, target] = [new PageElement('main'), new PageElement(tag), new PageElement('span')];
  root.appendChild(place);
  place.appendChild(target);
  for (const [name, value] of Object.entries(attributes)) place.setAttribute(name, value);
  if (overflowX) place.style.overflowX = String(overflowX);
  Object.assign(place, { clientWidth: 300, scrollWidth: scrollWidth ?? 300 });
  const excluded = (options?: { excludeInteractive: boolean }) => isSwipeExcludedTarget(target as never, root as never, options);
  expect([excluded(), excluded({ excludeInteractive: false })]).toEqual([onPage, onDrawer]);
});
