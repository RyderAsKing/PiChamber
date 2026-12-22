import type React from 'react';

import { getDisplayPath } from '@/components/views/files/filesViewModel';

/** Dragging a file or folder onto the composer mentions it there. */
export const dragFile = (event: React.DragEvent, root: string, path: string) => {
  event.dataTransfer.setData('application/x-pichamber-file-path', getDisplayPath(root, path));
  event.dataTransfer.effectAllowed = 'copy';
};
