import type { AttachedFile } from '@/stores/types/sessionTypes';
import { toServerFileUrl } from '../attachments/filePaths';

/** The files as they travel: one that is on the server goes as its `file://` URL. */
export const attachmentsForSend = (files: readonly AttachedFile[] = []): AttachedFile[] => files.map((file) => ({
    ...file,
    dataUrl: file.source === 'server' && file.serverPath ? toServerFileUrl(file.serverPath) : file.dataUrl,
}));
