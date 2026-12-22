// When a session nobody uses leaves memory: one timer per idle session, put
// off while a request uses the session, and one disposal at a time.

/**
 * `canDispose(sessionId)` tells whether the session is idle, `isHeld(sessionId)`
 * whether an idle one has background work left, `isUrgent(sessionId)` whether it
 * goes at its first idle moment, and `dispose(sessionId)` lets go of it.
 */
export const createSessionIdle = ({ timeoutMs, canDispose, isHeld, isUrgent, dispose }) => {
  const timers = new Map();
  const requests = new Map();
  const disposals = new Map();
  let running = false;

  const cancel = (sessionId) => {
    clearTimeout(timers.get(sessionId));
    timers.delete(sessionId);
  };
  const cancelAll = () => {
    for (const sessionId of [...timers.keys()]) cancel(sessionId);
  };

  const disposeIfIdle = (sessionId) => {
    const current = disposals.get(sessionId);
    if (current) return current;
    if (!canDispose(sessionId)) return Promise.resolve();
    cancel(sessionId);
    const disposal = dispose(sessionId).finally(() => disposals.delete(sessionId));
    disposals.set(sessionId, disposal);
    return disposal;
  };

  const schedule = (sessionId) => {
    cancel(sessionId);
    if (!running) return;
    timers.set(sessionId, setTimeout(() => {
      timers.delete(sessionId);
      // Background work gives no sign when it ends, so ask again later.
      if (canDispose(sessionId) && isHeld(sessionId)) schedule(sessionId);
      else void disposeIfIdle(sessionId);
    }, isUrgent(sessionId) ? 0 : timeoutMs));
  };

  /**
   * Start the session's idle lifetime again. A busy session gets no timer: the
   * event that ends its work calls this.
   */
  const touch = (sessionId) => {
    cancel(sessionId);
    if (!disposals.has(sessionId) && canDispose(sessionId)) schedule(sessionId);
  };

  return {
    cancel,
    /** Start the idle lifetime of a session whose work just ended, even if Pi does not say so yet. */
    schedule,
    touch,
    disposeIfIdle,
    isDisposing: (sessionId) => disposals.has(sessionId),
    isInUse: (sessionId) => requests.has(sessionId),
    /** Resolves once a disposal under way has ended; a session is opened again only then. */
    disposed: async (sessionId) => { await disposals.get(sessionId); },
    /** Keep the session while a request uses it, until the returned function is called. */
    hold(sessionId) {
      requests.set(sessionId, (requests.get(sessionId) ?? 0) + 1);
      cancel(sessionId);
      return () => {
        const remaining = (requests.get(sessionId) ?? 1) - 1;
        if (remaining > 0) {
          requests.set(sessionId, remaining);
          return;
        }
        requests.delete(sessionId);
        touch(sessionId);
      };
    },
    start: () => { running = true; },
    stop() {
      running = false;
      cancelAll();
      requests.clear();
    },
    /** Stop every timer and wait for the disposals under way, so none is done twice. */
    async settle() {
      cancelAll();
      await Promise.all(disposals.values());
    },
  };
};
