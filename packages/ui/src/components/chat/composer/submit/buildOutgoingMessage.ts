import type { AttachedFile } from '@/stores/types/sessionTypes';
import { useSnippetsStore } from '@/stores/useSnippetsStore';
import { toServerFileUrl } from '../attachments/filePaths';

/** The files as they travel: one that is on the server goes as its `file://` URL. */
export const attachmentsForSend = (files: readonly AttachedFile[] = []): AttachedFile[] => files.map((file) => ({
    ...file,
    dataUrl: file.source === 'server' && file.serverPath ? toServerFileUrl(file.serverPath) : file.dataUrl,
}));

/** The text with its `#snippets` written out; as it is when they cannot be read. */
export function expandSnippets(text: string, directory: string | undefined): string {
    try {
        return useSnippetsStore.getState().expandText(text, directory);
    } catch (error) {
        console.warn('Failed to expand snippets, sending the text as written:', error);
        return text;
    }
}
