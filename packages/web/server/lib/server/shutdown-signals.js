/**
 * Runs `shutDown` on the first SIGINT or SIGTERM. A second signal gets the
 * default action, so a shutdown that hangs can still be interrupted.
 *
 * The listener stays registered until the signal has reached every listener.
 * Pi's dependencies load `signal-exit`, which kills the process at once when it
 * finds no listeners but its own, and a `once` listener is gone by then.
 */
export const onShutdownSignal = (shutDown, target = process) => {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const listener = () => {
      setImmediate(() => target.removeListener(signal, listener));
      shutDown();
    };
    target.on(signal, listener);
  }
};
