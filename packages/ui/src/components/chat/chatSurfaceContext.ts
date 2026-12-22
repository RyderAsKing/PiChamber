import React from 'react';

/** True inside the desktop app's Mini Chat window. */
export const MiniChatContext = React.createContext(false);

export const useIsMiniChat = (): boolean => React.useContext(MiniChatContext);
