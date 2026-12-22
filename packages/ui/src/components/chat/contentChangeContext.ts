import React from 'react';
import type { ContentChangeReason } from '@/hooks/useChatAutoFollow';

/** Tells the chat that a row grew or shrank, so it can keep the end in view. */
export const ContentChangeContext = React.createContext<(reason?: ContentChangeReason) => void>(() => {});

export const useContentChange = () => React.useContext(ContentChangeContext);
