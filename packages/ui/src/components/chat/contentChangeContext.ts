import React from 'react';
import type { ContentChangeReason } from '@/hooks/useChatAutoFollow';

/** Tells the chat that a row grew or shrank, so it can keep the end in view. */
export const ContentChangeContext = React.createContext<(reason?: ContentChangeReason) => void>(() => {});

export const useContentChange = () => React.useContext(ContentChangeContext);

/** Asks the chat whether a panel above a message may close by itself, and to keep the reader's place while it does. */
export const CloseAboveContext = React.createContext<(panelId: string, messageId: string) => boolean>(() => true);

export const useCloseAbove = () => React.useContext(CloseAboveContext);
