import React from 'react';

/**
 * Base UI plays an enter animation only on a closed → open change, so a dialog
 * that mounts already open (a conditional or lazy one) pops in without it.
 * This reports such a dialog closed for its first render and opens it before
 * the browser paints. `undefined` (uncontrolled) passes through.
 */
export function useAnimatedOpen<T extends boolean | undefined>(open: T): T {
  const [hasMounted, setHasMounted] = React.useState(open !== true);
  React.useLayoutEffect(() => setHasMounted(true), []);
  return hasMounted ? open : (false as T);
}
