import { toast } from '@/components/ui';
import { getCachedCommandCatalog } from '@/stores/useCommandCatalogStore';
import { useConfigStore } from '@/stores/useConfigStore';
import { useMessageQueueStore, type MessageQueueTarget } from '@/stores/messageQueueStore';
import { isQueuedSendUnconfirmedError } from '@/stores/queuedSendReceipt';
import { useSnippetsStore } from '@/stores/useSnippetsStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { attachmentsForSend } from './buildOutgoingMessage';
import { reportSendFailure } from './sendFailure';
import { isRegisteredExtensionCommand, localCommandName, runLocalCommand } from './slashCommands';

const UNCONFIRMED = 'Follow-up status uncertain. Check status before retrying.';

/**
 * Sends one waiting follow-up into the running turn, by itself: what is in the
 * message box has no part in it. The entry is claimed before anything is
 * awaited, so the automatic send cannot deliver it a second time.
 */
export async function sendFollowUpNow(target: MessageQueueTarget, messageId: string): Promise<void> {
    const queue = useMessageQueueStore.getState();
    const entry = queue.claimQueuedMessage(target, messageId);
    if (!entry) return;
    try {
        const command = localCommandName(entry.content);
        if (command) {
            if (await runLocalCommand(command, entry.content, target.sessionId)) queue.completeQueuedSend(target, entry.id);
            else queue.markSendFailed(target, entry.id);
            return;
        }

        // It keeps the model it was written for, and never takes the thinking
        // level chosen since.
        const { currentProviderId, currentModelId } = useConfigStore.getState();
        const providerID = entry.sendConfig?.providerID ?? currentProviderId;
        const modelID = entry.sendConfig?.modelID ?? currentModelId;
        const isExtensionCommand = (entry.attachments?.length ?? 0) === 0
            && isRegisteredExtensionCommand(entry.content, getCachedCommandCatalog(target.directory));
        if ((!providerID || !modelID) && !isExtensionCommand) {
            toast.error('Select a provider and model before sending a message.');
            return;
        }

        // Written down before the send, so a reload does not send it again.
        const attempt = queue.markDeliveryAttempt(target, entry.id, 'steer');
        if (!attempt?.streamEpoch) {
            queue.markSendUnconfirmed(target, entry.id, 'steer');
            toast.error(UNCONFIRMED);
            return;
        }
        const attachments = attachmentsForSend(entry.attachments);
        try {
            await useSessionUIStore.getState().sendMessage(
                await useSnippetsStore.getState().expandText(entry.content, target.directory),
                { providerID, modelID, variant: entry.sendConfig?.variant },
                { target, delivery: 'steer', operationId: entry.id, streamEpoch: attempt.streamEpoch, attachments },
            );
            queue.completeQueuedSend(target, entry.id);
        } catch (error) {
            if (isQueuedSendUnconfirmedError(error)) {
                queue.markSendUnconfirmed(target, entry.id, 'steer');
                console.warn('Follow-up send unconfirmed:', error);
                toast.error(UNCONFIRMED);
                return;
            }
            queue.markSendFailed(target, entry.id);
            reportSendFailure(error, target.sessionId, attachments.length > 0);
        }
    } finally {
        queue.clearSending(target, entry.id);
    }
}
