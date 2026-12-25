import React from 'react';

import { useFontPreferences } from '@/hooks/useFontPreferences';
import { loadUiFont } from '@/lib/fontLoader';
import { appBootReadyPromise } from './appBootReady';

// A slow or missing font never holds the app back longer than this.
const LONGEST_WAIT_MS = 2500;

/** True once the first paint can be final: the font is there and the saved sizes are applied. */
export function useFontsReady(): boolean {
  const { uiFont } = useFontPreferences();
  const [ready, setReady] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    const loaded = Promise.allSettled([loadUiFont(uiFont), document.fonts?.ready, appBootReadyPromise]);
    const timeout = new Promise((resolve) => setTimeout(resolve, LONGEST_WAIT_MS));
    void Promise.race([loaded, timeout]).then(() => {
      // Two frames, so that the applied styles are on the page before it shows.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (!cancelled) setReady(true);
      }));
    });
    return () => { cancelled = true; };
  }, [uiFont]);

  return ready;
}
