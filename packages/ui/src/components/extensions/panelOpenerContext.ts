import React from 'react';

/** Opens one of the session's extension panels, at a row when `itemId` is set. */
export type OpenPanel = (panelId: string, itemId?: string) => void;

export const OpenerContext = React.createContext<OpenPanel | null>(null);

/** The nearest opener, or null where panels cannot open (no session, no folder). */
export const useExtensionPanelOpener = (): OpenPanel | null => React.useContext(OpenerContext);
