import { toast } from '@/components/ui';
import type { GitAPI } from '@/lib/api/types';
import { getRuntimeKey } from '@/lib/runtime-switch';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { getWorktreeCreationKey, useWorktreeCreationStore } from '@/stores/useWorktreeCreationStore';
import { useWorktreeStore } from '@/stores/useWorktreeStore';
import { useInputStore } from '@/sync/input-store';
import { useSessionUIStore } from '@/sync/session-ui-store';
import type { DraftWorktreeIntent, NewSessionDraftState, SendMessageOptions } from '@/sync/session-ui-types';
import { errorMessage } from '@/lib/errorMessage';
import { attachmentsForSend } from './buildOutgoingMessage';
import { captureWorktreeAttachments } from './worktreeAttachments';

const KEPT = 'Your prompt was kept in Background tasks. Use Restore draft to retry.';

interface WorktreeSend {
    draft: NewSessionDraftState;
    intent: DraftWorktreeIntent;
    prompt: string;
    mentions: readonly string[];
    files: readonly AttachedFile[];
    git: GitAPI | undefined;
    /** Empties the message box, once the message is safely in the task. */
    clearBox: () => void;
    send: (options: SendMessageOptions) => Promise<void>;
}

/**
 * Sends the first message of a session that starts in a worktree of its own.
 * Making the worktree takes a while, so the message moves into a background
 * task and the box goes on to a new draft. A message that does not get out
 * stays in its task, to be put back with Restore draft.
 */
export async function sendFromNewWorktree({ draft, intent, prompt, mentions, files, git, clearBox, send }: WorktreeSend): Promise<void> {
    let attachments: AttachedFile[];
    try {
        attachments = await captureWorktreeAttachments(files);
    } catch {
        toast.error('Attachment data could not be saved for the worktree send.');
        return;
    }
    clearBox();
    const tasks = useWorktreeCreationStore.getState();
    const creating = tasks.request({
        taskId: draft.id ?? undefined,
        intent,
        prompt,
        failedSend: { prompt, confirmedMentions: mentions, attachments },
        git,
        refreshProject: useWorktreeStore.getState().refreshProject,
    }).catch(() => null);
    useInputStore.getState().detachAttachedFiles(attachments.map(({ id }) => id));
    toast.info('Worktree queued', draft.id ? { id: `worktree-queued:${draft.id}` } : undefined);
    useSessionUIStore.getState().openNewSessionDraft();

    const receipt = await creating;
    const task = draft.id ?? getWorktreeCreationKey(intent);
    const kept = tasks.getEntryByKey(task)?.failedSend;
    if (!receipt || intent.runtimeKey !== getRuntimeKey()) {
        toast.error('Worktree creation failed', { description: kept ? KEPT : 'Your prompt was not sent.' });
        return;
    }
    try {
        await send({ worktreeCreationReceipt: receipt, draftSnapshot: draft, attachments: attachmentsForSend(attachments) });
        if (kept) tasks.markWorktreePromptSucceeded(task, kept);
    } catch (error) {
        console.error('Message send failed:', error);
        if (kept) tasks.markWorktreePromptFailed(task, kept, errorMessage(error, 'Prompt failed to send.'));
        toast.error('Prompt failed to send', kept ? { description: KEPT } : undefined);
    }
}
