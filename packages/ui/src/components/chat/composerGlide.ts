import React from 'react';
import { prefersReducedMotion } from '@/lib/device';

const GLIDE: KeyframeAnimationOptions = { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' };

/** Where a page's centred composer ended, kept only while React swaps that page for the next. */
let leftAt: { box: HTMLElement; bottom: number; held: boolean } | null = null;

// The card, not the box around it: the two pages pad that differently. Its
// lower edge holds the send button, and stays put as the sent text clears.
const cardBottom = (box: HTMLElement) => box.querySelector('.input-card')?.getBoundingClientRect().bottom ?? null;

/**
 * For the box of a composer in the middle of a page. A draft that is sent
 * (`sending`) shows its new session's empty page until the message is there:
 * the composer holds its place then, and the page does not fade in again.
 */
export const useCentredComposer = (centred: boolean, sending: boolean) => {
  const ref = React.useRef<HTMLDivElement>(null);
  const sendingRef = React.useRef(sending);
  React.useLayoutEffect(() => {
    const box = ref.current;
    if (!centred || !box) return;
    const bottom = cardBottom(box);
    // StrictMode runs this twice for one box.
    let held = leftAt?.box === box && leftAt.held;
    if (sendingRef.current && leftAt && leftAt.box !== box && bottom !== null) {
      held = true;
      // Not a transform: that would hold the composer's popups inside this box.
      box.style.top = `${leftAt.bottom - bottom}px`;
      box.parentElement!.style.animation = 'none';
    }
    return () => {
      const last = cardBottom(box);
      leftAt = last === null ? null : { box, bottom: last, held };
      queueMicrotask(() => { leftAt = null; });
    };
  }, [centred]);
  return ref;
};

/**
 * For the box of a composer at the foot of a chat: one that takes over from a
 * centred composer slides down from it. `sent` is false for a chat that was
 * only opened, which is there at once. A quick turn can be over by now, so a
 * page that held its composer counts as sent too.
 */
export const useDockedComposer = (sent: boolean) => {
  const ref = React.useRef<HTMLDivElement>(null);
  const sentRef = React.useRef(sent);
  React.useLayoutEffect(() => {
    const box = ref.current;
    if (!box || !leftAt || !(sentRef.current || leftAt.held) || typeof box.animate !== 'function' || prefersReducedMotion()) return;
    const bottom = cardBottom(box);
    if (bottom === null || Math.abs(leftAt.bottom - bottom) < 1) return;
    box.animate([{ transform: `translateY(${leftAt.bottom - bottom}px)` }, { transform: 'none' }], GLIDE);
  }, []);
  return ref;
};
