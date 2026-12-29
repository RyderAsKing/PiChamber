import React from 'react';

/** Runs a change the user asked for (opening a shelf, showing more) and moves the list to it. */
export const ListMotionContext = React.createContext<(change: () => void) => void>((change) => change());
