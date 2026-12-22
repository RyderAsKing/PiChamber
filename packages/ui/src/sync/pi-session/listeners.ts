/** A set of listeners where one that throws does not stop the others. */
export const createListeners = <T>(name: string) => {
  const listeners = new Set<(value: T) => void>();
  return {
    subscribe: (listener: (value: T) => void): (() => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notify: (value: T): void => {
      for (const listener of [...listeners]) {
        try {
          listener(value);
        } catch (error) {
          console.error(`[pi-session-store] ${name} listener failed`, error);
        }
      }
    },
  };
};

/**
 * Runs `task` one at a time. Asked again while it runs, it runs once more
 * afterwards, because the running one may have read what was there before.
 * A failed run counts as a run.
 */
export const oneAtATime = (
  task: () => Promise<unknown>,
  isStillWanted: () => boolean = () => true,
): (() => void) => {
  let running = false;
  let again = false;
  const run = (): void => {
    again = running;
    if (running) return;
    running = true;
    void task().catch(() => undefined).finally(() => {
      running = false;
      if (again && isStillWanted()) run();
    });
  };
  return run;
};
