import React from 'react';

import { toast } from '@/components/ui';
import { downloadFromMessage, upsertDownload } from '@/lib/serverBrowser/downloads';
import type { ServerBrowserDownload, ServerBrowserMessage } from '@/lib/serverBrowser/protocol';

/** The page's downloads, and whether their list is open. */
export const useServerBrowserDownloads = () => {
  const [downloads, setDownloads] = React.useState<ServerBrowserDownload[]>([]);
  const [open, setOpenState] = React.useState(false);
  // Read as messages arrive: a small file can start and finish before a render.
  const openRef = React.useRef(false);
  const setOpen = (next: boolean) => {
    openRef.current = next;
    setOpenState(next);
  };
  // Each download's last state this pane has seen, across reconnects.
  const seen = React.useRef(new Map<string, ServerBrowserDownload['state']>()).current;

  const onDownload = (message: Extract<ServerBrowserMessage, { type: 'download' }>) => {
    const download = downloadFromMessage(message);
    setDownloads((current) => upsertDownload(current, download));
    const previous = seen.get(download.id);
    seen.set(download.id, download.state);
    // A new download opens the list under the page.
    if (previous === undefined && download.state === 'inProgress') return setOpen(true);
    // Only a change this pane saw happen is announced, and only when
    // the list is hidden; a reconnect replays finished downloads quietly.
    if (previous !== 'inProgress' || openRef.current) return;
    if (download.state === 'completed') {
      toast.success(`Downloaded ${download.filename} on the server`, { action: { label: 'Show', onClick: () => setOpen(true) } });
    } else if (download.state === 'failed') {
      toast.error(`Download of ${download.filename} failed`);
    }
  };

  const onRemoved = (id: string) => {
    seen.delete(id);
    setDownloads((current) => current.filter((download) => download.id !== id));
  };

  return { downloads, open, setOpen, onDownload, onRemoved };
};
