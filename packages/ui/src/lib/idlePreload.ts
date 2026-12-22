/**
 * Runs preloads one at a time, each in its own idle period, so fetching and
 * evaluating a chunk never lands on top of a click or a stream. Returns a
 * cancel function.
 */
export const preloadWhenIdle = (
  preloads: ReadonlyArray<() => Promise<unknown>>,
  startDelayMs = 1500,
): (() => void) => {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (connection?.saveData) return () => undefined;

  let cancelled = false;
  let cancelPending: () => void = () => undefined;

  const next = (index: number) => {
    if (cancelled || index >= preloads.length) return;
    const run = () => {
      if (cancelled) return;
      void preloads[index]().catch(() => undefined).then(() => next(index + 1));
    };
    // Safari and WKWebView have no requestIdleCallback.
    if (typeof window.requestIdleCallback === 'function') {
      // Chrome can go long without calling a window idle.
      const handle = window.requestIdleCallback(run, { timeout: 1000 });
      cancelPending = () => window.cancelIdleCallback(handle);
    } else {
      const timer = window.setTimeout(run, 200);
      cancelPending = () => window.clearTimeout(timer);
    }
  };

  const start = window.setTimeout(() => next(0), startDelayMs);
  cancelPending = () => window.clearTimeout(start);
  return () => {
    cancelled = true;
    cancelPending();
  };
};
