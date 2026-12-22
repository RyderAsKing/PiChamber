import type { AttachedFile } from '@/stores/types/sessionTypes';
import { cloneAttachmentSnapshot } from '@/sync/attachment-snapshots';
import { serializeAttachmentsForQueue } from '@/sync/input-store';

/**
 * A copy of the files for a message that waits for its worktree, with their
 * bytes: an upload can expire before the worktree is there. Rejects when the
 * bytes of a local file are gone.
 */
export const captureWorktreeAttachments = async (files: readonly AttachedFile[]): Promise<AttachedFile[]> =>
    (await serializeAttachmentsForQueue(files)).map(cloneAttachmentSnapshot);
