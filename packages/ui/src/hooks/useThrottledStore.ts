import React from 'react';

type ReadableStore<S> = {
  getState: () => S;
  subscribe: (listener: () => void) => () => void;
};

/**
 * Read a store that background work updates in bursts (git status and worktree
 * discovery report once per folder), rendering at most once per `intervalMs`.
 * The first change after a quiet spell shows at once, so a user's own action
 * is never delayed; the rest of a burst lands together at the end of the
 * interval. `selector` must be stable or change only with its inputs, and must
 * return a stable reference for unchanged content.
 */
export function useThrottledStore<S, T>(
  store: ReadableStore<S>,
  selector: (state: S) => T,
  intervalMs = 120,
): T {
  const viewRef = React.useRef<{ selector: (state: S) => T; value: T } | null>(null);

  const subscribe = React.useCallback((listener: () => void) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let changed = false;
    const publish = () => {
      changed = false;
      const view = viewRef.current;
      if (view) {
        const value = view.selector(store.getState());
        if (Object.is(value, view.value)) return false;
        viewRef.current = { selector: view.selector, value };
      }
      listener();
      return true;
    };
    const startInterval = () => {
      timer = setTimeout(() => {
        timer = null;
        if (changed && publish()) startInterval();
      }, intervalMs);
    };
    const unsubscribe = store.subscribe(() => {
      if (timer !== null) {
        changed = true;
        return;
      }
      if (publish()) startInterval();
    });
    // A change between render and subscribe has no event of its own.
    publish();
    return () => {
      if (timer !== null) clearTimeout(timer);
      unsubscribe();
    };
  }, [intervalMs, store]);

  const getSnapshot = () => {
    const view = viewRef.current;
    if (view && view.selector === selector) return view.value;
    // New inputs (another folder set, another session) read the latest state now.
    const value = selector(store.getState());
    viewRef.current = { selector, value };
    return value;
  };

  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
