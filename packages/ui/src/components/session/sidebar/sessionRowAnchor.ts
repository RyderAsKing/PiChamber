import { streamPerfCount } from '@/stores/utils/streamDebug';

const cancelScrollAnchorByContainer = new WeakMap<HTMLElement, () => void>();
const settleByContainer = new WeakMap<HTMLElement, () => void>();

/** Holds the pressed row now instead of on the next frame, so a list that animates measures its final places. */
export const settleHeldSessionRow = (list: HTMLElement): void => {
  for (const container of list.querySelectorAll<HTMLElement>('.overlay-scrollbar-container')) settleByContainer.get(container)?.();
};

export const holdSessionRowPosition = (target: HTMLElement): void => {
  if (typeof window === 'undefined') return;
  const row = target.closest<HTMLElement>('[data-session-row]');
  const container = row?.closest<HTMLElement>('.overlay-scrollbar-container');
  if (!row || !container) return;

  cancelScrollAnchorByContainer.get(container)?.();

  const initialTop = row.getBoundingClientRect().top;
  let remainingFrames = 3;
  let cancelled = false;
  let frameId: number | null = null;
  const cancel = () => {
    cancelled = true;
    if (frameId !== null) window.cancelAnimationFrame(frameId);
    frameId = null;
    cancelScrollAnchorByContainer.delete(container);
    settleByContainer.delete(container);
    container.removeEventListener('wheel', cancel);
    container.removeEventListener('touchstart', cancel);
  };
  const settle = () => {
    const delta = row.getBoundingClientRect().top - initialTop;
    if (Math.abs(delta) <= 0.5) return;
    container.scrollTop += delta;
    streamPerfCount('ui.sidebar.selection_scroll_anchor_adjustment');
  };
  const restore = () => {
    if (cancelled || !row.isConnected || !container.isConnected) {
      cancel();
      return;
    }
    settle();
    remainingFrames -= 1;
    if (remainingFrames <= 0) {
      cancel();
      return;
    }
    frameId = window.requestAnimationFrame(restore);
  };

  container.addEventListener('wheel', cancel, { passive: true });
  container.addEventListener('touchstart', cancel, { passive: true });
  cancelScrollAnchorByContainer.set(container, cancel);
  settleByContainer.set(container, settle);
  frameId = window.requestAnimationFrame(restore);
};
