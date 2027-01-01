import React from 'react';

import { isMobileConnectionUncertain } from '@/apps/mobile/mobileRecoveryStatus';
import { toast } from '@/components/ui';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { getChatDraftIdentityKey, type ChatDraftIdentity } from '@/lib/chatDraftPersistence';
import { createMessageQueueTarget, useMessageQueueStore } from '@/stores/messageQueueStore';
import { areAttachmentsReadyToSend, hasPendingAttachmentUploads, type AttachedFile } from '@/stores/types/sessionTypes';
import { getCachedCommandCatalog } from '@/stores/useCommandCatalogStore';
import { useConfigStore } from '@/stores/useConfigStore';
import { useSnippetsStore } from '@/stores/useSnippetsStore';
import { serializeAttachmentsForQueue, useInputStore } from '@/sync/input-store';
import { useSessionUIStore } from '@/sync/session-ui-store';
import type { SendMessageOptions } from '@/sync/session-ui-types';
import { mentionsAsPaths } from '../language/mentions';
import type { ComposerBox } from '../state/useComposerBox';
import { useDraftBranchCheckout } from '../state/useDraftBranchCheckout';
import { attachmentsForSend } from './buildOutgoingMessage';
import { reportSendFailure } from './sendFailure';
import { sendFollowUpNow } from './sendFollowUpNow';
import { isRegisteredExtensionCommand, localCommandName, runLocalCommand, slashCommandName } from './slashCommands';
import { sendFromNewWorktree } from './worktreeSend';

/** What the box holds: a message, a shell command, or one whose output the model never sees. */
export type ComposerMode = 'normal' | 'shell' | 'shell-private';

export const OFFLINE = 'Connection lost. Waiting to reconnect — your draft is kept.';
export const UPLOADING = 'Uploading attachments…';
export const UPLOAD_FAILED = 'Retry or remove failed attachments';

interface ComposerSubmitOptions {
    mode: ComposerMode;
    identity: ChatDraftIdentity | null;
    sessionId: string | null;
    directory: string | undefined;
    /** A turn is running in the session. */
    busy: boolean;
    /** An extension command runs without a turn: there is nothing to steer. */
    commandRunning: boolean;
    isMobile: boolean;
    /** The message goes out: leave the message history. */
    onSend: () => void;
    scrollToBottom?: () => void;
}

/**
 * What is on its way to Pi. The box keeps its text until Pi has it, so a second
 * Enter would send it again. Not a ref: the box can be mounted anew meanwhile.
 */
const goingOut = new Set<string>();
const outgoingKey = (identity: ChatDraftIdentity | null, text: string, files: readonly AttachedFile[]) =>
    JSON.stringify([identity && getChatDraftIdentityKey(identity), text, files.map(({ id }) => id)]);

/** Says what keeps the message from going out, if anything does. */
function isHeldBack(files: readonly AttachedFile[]): boolean {
    if (isMobileConnectionUncertain()) toast.error(OFFLINE);
    else if (areAttachmentsReadyToSend(files)) return false;
    else if (hasPendingAttachmentUploads(files)) toast.info(UPLOADING);
    else toast.error(UPLOAD_FAILED);
    return true;
}

/**
 * Where a message goes when it leaves the box: to Pi, into the running turn,
 * into the list of follow-ups, or to PiChamber's own commands.
 *
 * The text and files stay in the box until Pi has them, so a failed send needs
 * no restoring. A send belongs to the draft it left, wherever the user is by then.
 */
export function useComposerSubmit(box: ComposerBox, options: ComposerSubmitOptions) {
    const { git } = useRuntimeAPIs();
    const branchIntent = useSessionUIStore((state) => state.newSessionDraft.branchIntent);
    const checkout = useDraftBranchCheckout(branchIntent);
    const latest = { ...options, git, ensureBranch: checkout.ensure };
    const latestRef = React.useRef(latest);
    React.useEffect(() => { latestRef.current = latest; });

    const actions = React.useMemo(() => {
        const submit = async (delivery?: 'steer') => {
            const { mode, identity, sessionId, directory, isMobile, onSend, scrollToBottom, git, ensureBranch } = latestRef.current;
            const ui = useSessionUIStore.getState();
            const draft = !sessionId && ui.newSessionDraft.open ? ui.newSessionDraft : null;
            const files = useInputStore.getState().attachedFiles;
            const written = box.textRef.current;
            const text = written.replace(/^\n+|\n+$/g, '');
            const isShell = mode !== 'normal';
            if (isHeldBack(files)) return;
            if (isShell && files.length > 0) {
                toast.error('Remove attachments to run a shell command.');
                return;
            }
            if (!written.trim() && files.length === 0) return;
            if (!sessionId && !draft) return;
            const outgoing = outgoingKey(identity, written, files);
            if (goingOut.has(outgoing)) return;

            const command = isShell ? null : localCommandName(text);
            if (command) {
                if (!sessionId) {
                    await runLocalCommand(command, text, sessionId);
                    return;
                }
                const clearBox = () => { onSend(); box.sent(identity, written); };
                if (command === 'compact') {
                    // It may carry instructions, which stay until Pi has them.
                    goingOut.add(outgoing);
                    if (await runLocalCommand(command, text, sessionId)) clearBox();
                    goingOut.delete(outgoing);
                    return;
                }
                // The others may write in the box themselves.
                clearBox();
                await runLocalCommand(command, text, sessionId);
                if (command !== 'timeline') scrollToBottom?.();
                return;
            }

            const { currentProviderId, currentModelId, currentVariant } = useConfigStore.getState();
            const isExtensionCommand = !isShell && files.length === 0 && isRegisteredExtensionCommand(text, getCachedCommandCatalog(directory));
            // Shell commands (in an open session) and registered extension commands run without a model;
            // normal messages, prompt templates, and skills still require one.
            if (!(currentProviderId && currentModelId) && !(isShell && sessionId) && !isExtensionCommand) {
                toast.error('Select a provider and model before sending a message.');
                return;
            }

            const send = (extra: SendMessageOptions) => useSessionUIStore.getState().sendMessage(
                outgoingText,
                { providerID: currentProviderId, modelID: currentModelId, variant: currentVariant },
                {
                    attachments: attachmentsForSend(files),
                    ...(isShell && { shell: { excludeFromContext: mode === 'shell-private' } }),
                    // Pi knows whether this is an extension's command, so the
                    // session is not named after it here.
                    ...(draft && !isShell && slashCommandName(text) !== null && { initialInputKind: 'extension-command' as const }),
                    ...extra,
                },
            );

            if (draft) {
                // One send per draft; other drafts and sessions stay free.
                if (draft.id && ui.sendingNewSessionDraftId === draft.id) return;
                ui.setSendingNewSessionDraftId(draft.id);
            }
            if (sessionId) goingOut.add(outgoing);
            let outgoingText = text;
            try {
                if (!isShell) outgoingText = await useSnippetsStore.getState().expandText(mentionsAsPaths(text, box.mentions), directory);
                if (draft?.worktreeIntent) {
                    await sendFromNewWorktree({
                        draft,
                        intent: draft.worktreeIntent,
                        prompt: box.marks + written,
                        mentions: [...box.mentions],
                        files,
                        git,
                        clearBox: () => { onSend(); box.sent(identity, written); },
                        send,
                    });
                    return;
                }
                const branchCheckoutReceipt = draft?.branchIntent
                    ? await ensureBranch(draft.branchIntent, draft.selectedProjectId ?? null)
                    : undefined;
                if (branchCheckoutReceipt === null) return;

                const target = sessionId ? createMessageQueueTarget(sessionId, directory) : null;
                // The user may have left the draft meanwhile. It is still what this starts.
                const open = useSessionUIStore.getState().newSessionDraft;
                const sending = send({
                    ...(target ? { target } : draft && { draftSnapshot: open.id === draft.id ? open : draft }),
                    ...(delivery && { delivery }),
                    ...(branchCheckoutReceipt && { branchCheckoutReceipt }),
                });
                onSend();
                if (isMobile) box.editorRef.current?.blur();
                else box.editorRef.current?.focus();
                requestAnimationFrame(() => scrollToBottom?.());
                try {
                    await sending;
                } catch (error) {
                    reportSendFailure(error, sessionId, files.length > 0);
                    if (draft && !isMobile) box.focusSoon();
                    return;
                }
                useInputStore.getState().detachAttachedFiles(files.map(({ id }) => id));
                box.sent(identity, written);
            } finally {
                goingOut.delete(outgoing);
                const { sendingNewSessionDraftId, setSendingNewSessionDraftId } = useSessionUIStore.getState();
                if (draft && sendingNewSessionDraftId === draft.id) setSendingNewSessionDraftId(null);
            }
        };

        let queueing = false;
        /** Keeps the message until the running turn ends. */
        const queueFollowUp = async () => {
            const { mode, identity, sessionId, directory, isMobile } = latestRef.current;
            const files = useInputStore.getState().attachedFiles;
            const written = box.textRef.current;
            const command = localCommandName(written);
            // Neither a shell command nor PiChamber's own have to wait, except
            // for /compact, which Pi can only run between turns.
            if (mode !== 'normal' || (command && command !== 'compact')) {
                await submit();
                return;
            }
            const target = sessionId ? createMessageQueueTarget(sessionId, directory) : null;
            if (isHeldBack(files) || queueing || !target || (!written.trim() && files.length === 0)) return;
            if (goingOut.has(outgoingKey(identity, written, files))) return;

            const { currentProviderId: providerID, currentModelId: modelID, currentVariant: variant } = useConfigStore.getState();
            const isExtensionCommand = files.length === 0 && isRegisteredExtensionCommand(written, getCachedCommandCatalog(directory));
            if (!(providerID && modelID) && command !== 'compact' && !isExtensionCommand) {
                toast.error('Select a provider and model before sending a message.');
                return;
            }

            queueing = true;
            try {
                const content = mentionsAsPaths(written.replace(/^\n+|\n+$/g, ''), box.mentions);
                const attachments = await serializeAttachmentsForQueue(attachmentsForSend(files));
                const added = useMessageQueueStore.getState().addToQueue(target, {
                    content,
                    attachments: attachments.length > 0 ? attachments : undefined,
                    sendConfig: providerID && modelID ? { providerID, modelID, variant } : undefined,
                });
                if (!added) {
                    toast.error('Follow-up limit reached. Remove a pending message before adding another.');
                    return;
                }
                useInputStore.getState().detachAttachedFiles(files.map(({ id }) => id));
                box.sent(identity, written);
                if (!isMobile) box.editorRef.current?.focus();
            } catch {
                toast.error('Attachment data could not be saved for the follow-up.');
            } finally {
                queueing = false;
            }
        };

        /** Send as the follow-up setting has it; `now` asks for the turn to be ended for it. */
        const primaryAction = (now = false) => {
            const { mode, sessionId, busy, commandRunning } = latestRef.current;
            const waiting = mode === 'normal' && Boolean(sessionId) && busy;
            if (waiting && (commandRunning || (!now && useMessageQueueStore.getState().followUpBehavior === 'queue'))) void queueFollowUp();
            else void submit(waiting && !now ? 'steer' : undefined);
        };

        const sendFollowUp = (messageId: string) => {
            const { sessionId, directory } = latestRef.current;
            const target = sessionId ? createMessageQueueTarget(sessionId, directory) : null;
            if (!target) return;
            if (isMobileConnectionUncertain()) toast.error(OFFLINE);
            else void sendFollowUpNow(target, messageId);
        };

        return { primaryAction, queueFollowUp, sendFollowUp };
    }, [box]);

    return { ...actions, checkout };
}
