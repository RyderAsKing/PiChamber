import React from 'react';

/** Each half of the swap: the old title fades out, then the new one fades in. */
export const TITLE_SWAP_FADE_MS = 150;

/** Classes for the element showing the title; `hidden` is the faded-out half. */
export const titleSwapClassName = (hidden: boolean): string => (
  hidden
    ? 'opacity-0 transition-opacity duration-150 ease-out motion-reduce:transition-none'
    : 'opacity-100 transition-opacity duration-150 ease-out motion-reduce:transition-none'
);

const prefersReducedMotion = (): boolean => (
  typeof window !== 'undefined'
  && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
);

/**
 * The title to draw for one session, with a short fade when a generated title
 * replaces the one shown (the start of the first prompt). Only a change that
 * lands while a title is being generated, or in the same update that ends the
 * run (the daemon writes the title just before it announces the end), fades;
 * a rename, a search, or another session's title swaps at once. A failed run
 * changes nothing, so the prompt title simply stays.
 *
 * `sessionId` resets the hook when one element starts showing another
 * session, so a header never fades between two sessions.
 */
export function useGeneratedTitleSwap(
  sessionId: string,
  title: string,
  generating: boolean,
): { text: string; hidden: boolean } {
  const [state, setState] = React.useState({ sessionId, text: title, hidden: false });
  const shownRef = React.useRef(state);
  shownRef.current = state;
  // A run was seen since the title last settled; cleared when a run ends
  // without a new title, so a later rename does not fade.
  const sawRunRef = React.useRef(generating);

  React.useEffect(() => {
    const shown = shownRef.current;
    if (shown.sessionId !== sessionId) {
      sawRunRef.current = generating;
      setState({ sessionId, text: title, hidden: false });
      return undefined;
    }
    if (generating) sawRunRef.current = true;
    if (title === shown.text) {
      if (!generating) sawRunRef.current = false;
      return undefined;
    }
    const fade = sawRunRef.current && !prefersReducedMotion();
    if (!generating) sawRunRef.current = false;
    if (!fade) {
      setState({ sessionId, text: title, hidden: false });
      return undefined;
    }
    setState({ sessionId, text: shown.text, hidden: true });
    const timer = window.setTimeout(() => {
      setState({ sessionId, text: title, hidden: false });
    }, TITLE_SWAP_FADE_MS);
    // A newer title (or an unmount) cancels this swap; the next run of the
    // effect shows the newest title.
    return () => window.clearTimeout(timer);
  }, [sessionId, title, generating]);

  // Until the effect catches up, never draw another session's title.
  if (state.sessionId !== sessionId) return { text: title, hidden: false };
  return { text: state.text, hidden: state.hidden };
}
