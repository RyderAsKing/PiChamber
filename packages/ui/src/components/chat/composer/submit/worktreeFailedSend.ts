/**
 * Putting back a message whose worktree send failed.
 *
 * Such a message lives in its background task (`failedSend`), in memory only,
 * until the user restores or dismisses it. Restoring never overwrites newer
 * text, never drops newer files, and never lands on another server: whenever
 * it cannot be done, the task keeps the message. The exact `failedSend` object
 * stands for one attempt, so a late restore cannot consume a newer one.
 */

import { createChatDraftIdentity, getChatDraftIdentityKey, readChatDraft, writeChatDraft } from '@/lib/chatDraftPersistence';
import { getRuntimeKey } from '@/lib/runtime-switch';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { useWorktreeCreationStore, type WorktreeCreationEntry } from '@/stores/useWorktreeCreationStore';
import { cloneAttachmentSnapshot } from '@/sync/attachment-snapshots';
import { useInputStore, type PendingWorktreeRestore } from '@/sync/input-store';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { currentDraftIdentity } from '../state/draftIdentity';

type AttachmentOverflow = { reason: 'attachment-limit'; limit: number; currentCount: number; missingCount: number };

export type WorktreeRestoreResult =
    /** `pending`: the open message box does it, as only it knows its unsaved text. */
    | { ok: true; reason?: 'pending' }
    | { ok: false; reason: 'missing' | 'runtime-mismatch' | 'invalid-target' | 'target-occupied' | 'open-failed' | 'dismissed' | 'navigated-away' }
    | { ok: false } & AttachmentOverflow;

const filesText = (count: number): string => `${count} ${count === 1 ? 'file' : 'files'}`;

/** What to tell the user about a restore, or null when there is nothing worth saying. */
export const describeWorktreeRestoreFailure = (
    result: WorktreeRestoreResult,
    entrypoint: 'background-task' | 'pending-composer',
): { title: string; description: string } | null => {
    if (result.ok) return null;
    const fromTasks = entrypoint === 'background-task';
    switch (result.reason) {
        case 'runtime-mismatch':
            return { title: 'The runtime changed', description: 'Your failed prompt was kept in Background tasks.' };
        case 'target-occupied':
            return {
                title: 'Draft already has content',
                description: `Your ${fromTasks ? 'failed' : 'restored'} prompt was kept in Background tasks.`,
            };
        case 'attachment-limit': {
            const { limit, currentCount, missingCount } = result;
            const toRemove = Math.max(1, currentCount + missingCount - limit);
            return {
                title: 'Too many attachments to restore',
                description: `Remove ${filesText(toRemove)} to restore ${filesText(missingCount)}. You can attach up to ${limit} files to one message.`,
            };
        }
        default:
            if (fromTasks ? result.reason === 'missing' : result.reason === 'dismissed' || result.reason === 'navigated-away') return null;
            return { title: 'Could not restore the failed prompt', description: 'Your prompt was kept in Background tasks.' };
    }
};

const currentDraftKey = (): string | null => {
    const identity = currentDraftIdentity();
    return identity && getChatDraftIdentityKey(identity);
};

/** The draft a task's message was written in, unless other text is saved there now. */
const findTarget = (entry: WorktreeCreationEntry, prompt: string) => {
    if (entry.intent.runtimeKey !== getRuntimeKey()) return { ok: false, reason: 'runtime-mismatch' } as const;
    const identity = createChatDraftIdentity(getRuntimeKey(), entry.intent.sourceDirectory, null);
    if (!identity) return { ok: false, reason: 'invalid-target' } as const;
    const saved = readChatDraft(identity).text;
    if (saved.trim() && saved !== prompt) return { ok: false, reason: 'target-occupied' } as const;
    return { ok: true, identity, key: getChatDraftIdentityKey(identity) } as const;
};

const restoreFiles = (key: string, files: readonly AttachedFile[]): AttachmentOverflow | null => {
    useInputStore.getState().activateAttachmentsDraft(key);
    const restored = useInputStore.getState().restoreAttachmentsForRetry(files);
    return restored.ok ? null : {
        reason: 'attachment-limit',
        limit: restored.limit,
        currentCount: restored.currentCount,
        missingCount: restored.missingCount,
    };
};

/** Restore draft: opens a new session where the message was written for, and puts it back there. */
export const restoreWorktreeFailedSend = (entryKey: string): WorktreeRestoreResult => {
    const store = useWorktreeCreationStore.getState();
    const entry = store.getEntryByKey(entryKey);
    const failedSend = entry?.failedSend;
    if (!entry || !failedSend) return { ok: false, reason: 'missing' };
    const target = findTarget(entry, failedSend.prompt);
    if (!target.ok) return target;
    const isOpen = currentDraftKey() === target.key;

    // Opened before anything is written, so the box saves the text it leaves
    // under its own draft, and then loads what is written here.
    try {
        useSessionUIStore.getState().openNewSessionDraft({
            directoryOverride: entry.intent.sourceDirectory,
            worktreeIntent: entry.intent,
        });
    } catch {
        return { ok: false, reason: 'open-failed' };
    }
    if (isOpen) {
        useInputStore.getState().requestWorktreeRestore({
            entryKey,
            prompt: failedSend.prompt,
            confirmedMentions: [...failedSend.confirmedMentions],
            targetKey: target.key,
            attachments: failedSend.attachments.map(cloneAttachmentSnapshot),
            expectedFailedSend: failedSend,
        });
        return { ok: true, reason: 'pending' };
    }

    writeChatDraft(target.identity, failedSend.prompt, failedSend.confirmedMentions);
    const overflow = restoreFiles(target.key, failedSend.attachments);
    if (overflow) return { ok: false, ...overflow };
    return store.consumeFailedSend(entryKey, failedSend) ? { ok: true } : { ok: false, reason: 'missing' };
};

/** The message box's part of a restore into the draft it shows, where `written` is its text. */
export const applyPendingWorktreeRestore = (pending: PendingWorktreeRestore, written: string): WorktreeRestoreResult => {
    const store = useWorktreeCreationStore.getState();
    const entry = store.getEntryByKey(pending.entryKey);
    const failedSend = entry?.failedSend;
    if (!entry || !failedSend || failedSend !== pending.expectedFailedSend) return { ok: false, reason: 'dismissed' };
    const target = findTarget(entry, pending.prompt);
    if (!target.ok) return target;
    if (target.key !== pending.targetKey) return { ok: false, reason: 'invalid-target' };
    if (currentDraftKey() !== target.key) return { ok: false, reason: 'navigated-away' };
    if (written.trim() && written !== pending.prompt) return { ok: false, reason: 'target-occupied' };

    writeChatDraft(target.identity, pending.prompt, pending.confirmedMentions);
    const overflow = restoreFiles(target.key, pending.attachments);
    if (overflow) return { ok: false, ...overflow };
    return store.consumeFailedSend(pending.entryKey, failedSend) ? { ok: true } : { ok: false, reason: 'dismissed' };
};

type WorktreeProgress = Pick<WorktreeCreationEntry, 'receipt' | 'failedSend' | 'state'> | null | undefined;

/** The worktree is there, and its first message is on its way. */
export const isWorktreePromptPending = (entry: WorktreeProgress): boolean =>
    Boolean(entry?.receipt && entry.failedSend && !entry.state);

/** The worktree is there and its message is out, so it can be opened or cleared. */
export const isWorktreeTaskCompleted = (entry: WorktreeProgress): boolean =>
    Boolean(entry?.receipt && !entry.failedSend && !entry.state);

export const shouldNotifyWorktreeReady = (entry: WorktreeCreationEntry | null | undefined): boolean =>
    isWorktreeTaskCompleted(entry) && !entry?.notificationSent;
