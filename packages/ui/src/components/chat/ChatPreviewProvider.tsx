import React from 'react';
import { lazyWithChunkRecovery } from '@/lib/chunkLoadRecovery';
import { ChatPreviewContext, type ChatPreview } from './chatPreviewContext';

const ChatPreviewDialog = lazyWithChunkRecovery(() => import('./ChatPreviewDialog'));

/** Holds the one large preview a chat can show, for its messages and its composer. */
export const ChatPreviewProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [preview, setPreview] = React.useState<ChatPreview | null>(null);
  const [open, setOpen] = React.useState(false);
  const show = React.useCallback((next: ChatPreview) => {
    setPreview(next);
    setOpen(true);
  }, []);

  return (
    <ChatPreviewContext.Provider value={show}>
      {children}
      {preview ? (
        <React.Suspense fallback={null}>
          <ChatPreviewDialog preview={preview} open={open} onOpenChange={setOpen} />
        </React.Suspense>
      ) : null}
    </ChatPreviewContext.Provider>
  );
};
