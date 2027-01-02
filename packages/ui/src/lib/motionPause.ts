/**
 * The root `data-motion-paused` attribute: when the user has chosen to pause
 * animations while another window is in front (or the page is hidden), CSS
 * pauses and JS-driven motion loops stop through this leaf module.
 *
 * A leaf with no app imports so components such as `WorkingMark` can read it
 * without pulling in the store.
 */
export const MOTION_PAUSED_ATTRIBUTE = 'data-motion-paused';

const listeners = new Set<() => void>();

/** Whether the page is currently holding motion still. */
export const isMotionPaused = (): boolean =>
  typeof document !== 'undefined'
  && document.documentElement?.hasAttribute(MOTION_PAUSED_ATTRIBUTE) === true;

/** Turns the paused state on or off, telling anything listening after a change. */
export const setMotionPaused = (paused: boolean): void => {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const root = document.documentElement;
  if (paused === root.hasAttribute(MOTION_PAUSED_ATTRIBUTE)) return;
  if (paused) root.setAttribute(MOTION_PAUSED_ATTRIBUTE, '');
  else root.removeAttribute(MOTION_PAUSED_ATTRIBUTE);
  for (const listener of [...listeners]) listener();
};

/** Hears whenever the paused state changes. */
export const subscribeMotionPaused = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
