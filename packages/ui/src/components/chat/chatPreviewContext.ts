import React from 'react';

export type PreviewImage = { url: string; filename?: string };

/** A picture (with the ones beside it) or a Mermaid diagram, shown large. */
export type ChatPreview = { images: PreviewImage[]; index: number } | { diagram: string };

export const ChatPreviewContext = React.createContext<((preview: ChatPreview) => void) | undefined>(undefined);

/** Undefined outside a chat, where nothing shows the preview. */
export const useOpenChatPreview = () => React.useContext(ChatPreviewContext);
