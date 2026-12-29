import { prefersReducedMotion } from '@/lib/device';
import { settleHeldSessionRow } from './sessionRowAnchor';

const MOVE: KeyframeAnimationOptions = { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' };
const ENTER: KeyframeAnimationOptions = { duration: 180, easing: 'ease-out' };
const LEAVE: KeyframeAnimationOptions = { duration: 100, easing: 'ease-out', fill: 'forwards' };

/** Past this many changed rows a list was replaced, not edited, and it swaps at once. */
const MAX_CHANGES = 8;

const ITEMS = '[data-session-row], [data-motion-key]';
const keyOf = (item: HTMLElement) => item.dataset.motionKey ?? item.dataset.sessionRow!;

interface Item {
  element: HTMLElement;
  rect: DOMRect;
  /** Not scrolled out of the part of the sidebar that holds it. */
  isSeen: boolean;
}

export type ListSnapshot = ReadonlyMap<string, Item>;

const running = new WeakMap<HTMLElement, Animation>();

const start = (element: HTMLElement, keyframes: Keyframe[], options: KeyframeAnimationOptions) => {
  running.set(element, element.animate(keyframes, options));
};

const measure = (root: HTMLElement): ReadonlyMap<string, Item> => {
  const views = new Map<Element, DOMRect>();
  const viewOf = (element: HTMLElement) => {
    // The list and every open shelf scroll on their own; shelf headings do not scroll.
    const view = element.closest('.overlay-scrollbar-container') ?? root;
    if (!views.has(view)) views.set(view, view.getBoundingClientRect());
    return views.get(view)!;
  };
  return new Map([...root.querySelectorAll<HTMLElement>(ITEMS)].map((element) => {
    const rect = element.getBoundingClientRect();
    const view = viewOf(element);
    return [keyOf(element), { element, rect, isSeen: rect.height > 0 && rect.bottom > view.top && rect.top < view.bottom }];
  }));
};

/** Where the rows and headings are on screen now, or null when nothing should move. */
export const captureList = (root: HTMLElement | null): ListSnapshot | null => (
  !root || typeof root.animate !== 'function' || document.hidden || prefersReducedMotion() ? null : measure(root)
);

/** The keys to leave where they are so that the fewest others jump: the longest run still in its old order. */
export const keysInOrder = (before: readonly string[], after: readonly string[]): Set<string> => {
  const was = new Map(before.map((key, index) => [key, index]));
  const kept = after.filter((key) => was.has(key));
  // tails[n] ends the best run of n + 1 keys found so far.
  const tails: string[] = [];
  const previous = new Map<string, string | undefined>();
  for (const key of kept) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (was.get(tails[middle])! < was.get(key)!) low = middle + 1;
      else high = middle;
    }
    previous.set(key, tails[low - 1]);
    tails[low] = key;
  }
  const run = new Set<string>();
  for (let key = tails.at(-1); key !== undefined; key = previous.get(key)) run.add(key);
  return run;
};

/** Pictures of rows that are gone, fading out where they were. One layer, so many rows cost one layout. */
const fadeOutCopies = (root: HTMLElement, origin: DOMRect, items: readonly Item[]) => {
  const layer = document.createElement('div');
  layer.inert = true;
  layer.setAttribute('aria-hidden', 'true');
  layer.style.cssText = 'position:absolute;inset:0;overflow:hidden;pointer-events:none';
  for (const { element, rect } of items) {
    const copy = element.cloneNode(true) as HTMLElement;
    // The list is read by these attributes (range selection, the next snapshot).
    delete copy.dataset.sessionRow;
    delete copy.dataset.motionKey;
    Object.assign(copy.style, {
      position: 'absolute', top: `${rect.top - origin.top}px`, left: `${rect.left - origin.left}px`,
      width: `${rect.width}px`, height: `${rect.height}px`, margin: '0',
    });
    layer.append(copy);
  }
  root.append(layer);
  const remove = () => layer.remove();
  layer.animate([{ opacity: 1 }, { opacity: 0 }], LEAVE).finished.then(remove, remove);
};

/**
 * Moves the list from a snapshot to what it shows now. Rows that kept their
 * order slide; one that jumped past others, or is new, fades in, since a row
 * has no fill and would slide over its neighbours' text.
 */
export const playList = (root: HTMLElement | null, before: ListSnapshot | null, limit = MAX_CHANGES): void => {
  if (!root || !before) return;
  // Rows still moving were measured where they were seen; their new place is without that.
  for (const { element } of before.values()) running.get(element)?.cancel();
  settleHeldSessionRow(root);
  const after = measure(root);
  const stayed = keysInOrder([...before.keys()], [...after.keys()]);
  const gone = [...before].filter(([key]) => !after.has(key)).map(([, item]) => item);
  if (before.size === 0 || after.size - stayed.size + gone.length > limit) return;

  const origin = root.getBoundingClientRect();
  for (const [key, { element, rect, isSeen }] of after) {
    const old = before.get(key);
    if (old && stayed.has(key)) {
      const distance = old.rect.top - rect.top;
      if (Math.abs(distance) > 0.5 && (isSeen || old.isSeen)) {
        start(element, [{ transform: `translateY(${distance}px)` }, { transform: 'none' }], MOVE);
      }
    } else if (isSeen) {
      start(element, [{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], ENTER);
    }
  }
  const seenGone = gone.filter((item) => item.isSeen);
  if (seenGone.length > 0) fadeOutCopies(root, origin, seenGone);
};
