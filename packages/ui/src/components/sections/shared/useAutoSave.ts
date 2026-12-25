import React from 'react';

const DELAY_MS = 450;

/**
 * Saves what a form holds once typing pauses, and at once when the form goes
 * away. `change` is null while there is nothing to save.
 */
export const useAutoSave = <T,>(change: T | null, save: (change: T) => unknown): void => {
  const latest = React.useRef({ change, save });
  latest.current = { change, save };
  const isWaiting = React.useRef(false);

  const key = change === null ? null : JSON.stringify(change);
  React.useEffect(() => {
    if (key === null) return;
    isWaiting.current = true;
    const timer = setTimeout(() => {
      isWaiting.current = false;
      if (latest.current.change !== null) latest.current.save(latest.current.change);
    }, DELAY_MS);
    return () => clearTimeout(timer);
  }, [key]);

  React.useEffect(() => () => {
    const { change: last, save: saveLast } = latest.current;
    if (isWaiting.current && last !== null) saveLast(last);
  }, []);
};
