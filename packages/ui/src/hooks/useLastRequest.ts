import React from 'react';

/** The latest request a dialog was opened with, so its text stays while it closes. */
export const useLastRequest = <T,>(request: T | null): T | null => {
  const last = React.useRef(request);
  if (request) last.current = request;
  return last.current;
};
