import { create } from 'zustand';
import { devtools, persist } from 'zustand/middleware';
import { createDeferredSafeJSONStorage } from './utils/safeStorage';
import type { AttachedFile } from './types/sessionTypes';
import { updateDesktopSettings } from '@/lib/persistence';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { piClient } from '@/lib/pi/client';
import { getObservedPiStreamEpoch } from '@/lib/pi/transport';
import { normalizePath } from '@/lib/pathNormalization';

export type FollowUpBehavior = 'steer' | 'queue';

export const DEFAULT_FOLLOW_UP_BEHAVIOR: FollowUpBehavior = 'queue';

export const isFollowUpBehavior = (value: unknown): value is FollowUpBehavior => (
    value === 'steer' || value === 'queue'
);

export const normalizeFollowUpBehavior = (
    value: unknown,
    legacyQueueModeEnabled?: boolean | null,
): FollowUpBehavior => {
    if (isFollowUpBehavior(value)) return value;
    // "immediate" was the same as "steer" on the wire, and was removed.
    if (value === 'immediate' || legacyQueueModeEnabled === false) return 'steer';
    return DEFAULT_FOLLOW_UP_BEHAVIOR;
};

export type QueuedDeliveryKind = 'prompt' | 'steer' | 'followUp';

/**
 * Marks a send whose outcome is not known yet. The server's receipt is kept per
 * kind, so sending again as another kind could deliver twice: an uncertain send
 * is resolved with Check status, never sent again.
 */
export interface QueuedDeliveryAttempt {
    kind: QueuedDeliveryKind;
    /** The queue id. */
    operationId: string;
    /** Daemon lifetime at dispatch. Missing in entries saved before sends carried it. */
    streamEpoch?: string;
}

export interface QueuedMessage {
    id: string;
    content: string;
    attachments?: AttachedFile[];
    createdAt: number;
    /** The model chosen when the message was queued. */
    sendConfig?: {
        providerID: string;
        modelID: string;
        variant?: string;
    };
    /** Saved before a send can deliver, so a reload holds the entry instead of sending it again. */
    deliveryAttempt?: QueuedDeliveryAttempt;
    /** The server refused it. Auto-send skips it; the user may still send it. */
    sendFailed?: boolean;
}

export type MessageQueueTarget = {
    runtimeKey: string;
    directory: string;
    sessionId: string;
};

const MAX_QUEUE_TARGETS = 50;
const MAX_MESSAGES_PER_QUEUE = 20;

export const createMessageQueueTarget = (
    sessionId: string,
    directory: string | null | undefined,
    runtimeKey: string = getRuntimeKey(),
): MessageQueueTarget | null => {
    const normalizedDirectory = normalizePath(directory);
    if (!runtimeKey || !normalizedDirectory || !sessionId) return null;
    return { runtimeKey, directory: normalizedDirectory, sessionId };
};

export const getMessageQueueKey = (target: MessageQueueTarget): string =>
    `${target.runtimeKey}\n${target.directory}\n${target.sessionId}`;

export const parseMessageQueueKey = (key: string): MessageQueueTarget | null => {
    const [runtimeKey, directory, ...sessionParts] = key.split('\n');
    return createMessageQueueTarget(sessionParts.join('\n'), directory, runtimeKey);
};

interface MessageQueueState {
    /** By runtime, directory and session (`getMessageQueueKey`). */
    queuedMessages: Record<string, QueuedMessage[]>;
    quarantinedLegacyMessages: Record<string, QueuedMessage[]>;
    followUpBehavior: FollowUpBehavior;
    /**
     * Messages whose send is awaiting the server. They stay in the queue until
     * it answers, which over a slow link takes seconds, so this is what stops a
     * second send, an edit or a removal meanwhile. Never saved: a restart has
     * no sends in flight, and `deliveryAttempt` covers the reload.
     */
    sendingIds: Record<string, string[]>;
}

interface MessageQueueActions {
    /** False, with nothing changed, when the queue or the number of queues is at its limit. */
    addToQueue: (target: MessageQueueTarget, message: Omit<QueuedMessage, 'id' | 'createdAt' | 'deliveryAttempt' | 'sendFailed'>) => boolean;
    /** The user's removal. A message being sent stays. */
    removeFromQueue: (target: MessageQueueTarget, messageId: string) => void;
    reorderQueue: (target: MessageQueueTarget, fromId: string, toId: string) => void;
    /** Takes a message out to edit it, with its uploads. Null while it is being sent. */
    popToInput: (target: MessageQueueTarget, messageId: string) => QueuedMessage | null;
    /** Drops what is still waiting. Messages being sent or uncertain stay, since their send will resolve. */
    clearQueue: (target: MessageQueueTarget) => void;
    /**
     * Takes one message for sending, from the latest state and before any
     * await, so of two senders only one gets it. Null when it is being sent or
     * uncertain. A refused message can be taken again.
     */
    claimQueuedMessage: (target: MessageQueueTarget, messageId: string) => QueuedMessage | null;
    clearSending: (target: MessageQueueTarget, messageId: string) => void;
    /** Saves the attempt. Call it before the first await of the send; null means do not send. */
    markDeliveryAttempt: (target: MessageQueueTarget, messageId: string, kind: QueuedDeliveryKind) => QueuedDeliveryAttempt | null;
    /** The server refused the message. */
    markSendFailed: (target: MessageQueueTarget, messageId: string) => void;
    /** The server refused before anything ran and will accept it later (the session is changing daemons). */
    releaseRefusedSend: (target: MessageQueueTarget, messageId: string) => void;
    /** The send may have arrived: keep, or add, the attempt. */
    markSendUnconfirmed: (target: MessageQueueTarget, messageId: string, kind: QueuedDeliveryKind) => void;
    /** The server took the message, and its uploads with it. */
    completeQueuedSend: (target: MessageQueueTarget, messageId: string) => void;
    /**
     * The message auto-send may send next. Refused ones are skipped, but an
     * earlier one being sent or uncertain holds the queue, to keep the order.
     */
    getAutoSendCandidate: (target: MessageQueueTarget) => QueuedMessage | null;
    setFollowUpBehavior: (behavior: FollowUpBehavior) => void;
}

type MessageQueueStore = MessageQueueState & MessageQueueActions;

type PersistedMessageQueueState = {
    queuedMessages?: Record<string, QueuedMessage[]>;
    quarantinedLegacyMessages?: Record<string, QueuedMessage[]>;
    followUpBehavior?: FollowUpBehavior;
    queueModeEnabled?: boolean;
};

export const migrateMessageQueueState = (persistedState: unknown, version: number): Partial<MessageQueueStore> => {
    const state = (persistedState ?? {}) as PersistedMessageQueueState;
    const legacyQueues = version < 2 ? (state.queuedMessages ?? {}) : {};
    return {
        queuedMessages: version < 2 ? {} : (state.queuedMessages ?? {}),
        quarantinedLegacyMessages: {
            ...(state.quarantinedLegacyMessages ?? {}),
            ...legacyQueues,
        },
        followUpBehavior: normalizeFollowUpBehavior(state.followUpBehavior, state.queueModeEnabled ?? null),
    };
};

/** The uploads of messages the user dropped. The server may still need those of an uncertain one. */
const deleteUploads = (target: MessageQueueTarget, dropped: readonly QueuedMessage[]): void => {
    if (target.runtimeKey !== getRuntimeKey()) return;
    const ids = dropped.filter((message) => !message.deliveryAttempt).flatMap((message) =>
        (message.attachments ?? []).flatMap(({ uploadState }) =>
            uploadState?.status === 'ready' ? [uploadState.attachmentId] : []));
    for (const id of new Set(ids)) {
        void piClient.deleteAttachment(id, { runtimeKey: target.runtimeKey }).catch(() => undefined);
    }
};

/** Sends need the current runtime and a daemon lifetime to check their receipt against. */
const currentEpoch = ({ runtimeKey, sessionId }: MessageQueueTarget): string | null =>
    runtimeKey === getRuntimeKey() ? getObservedPiStreamEpoch(runtimeKey, sessionId) ?? null : null;

/** The record with one list replaced. Empty lists are not kept. */
const withList = <T>(lists: Record<string, T[]>, key: string, list: T[]): Record<string, T[]> => {
    const next = { ...lists, [key]: list };
    if (list.length === 0) delete next[key];
    return next;
};

export const useMessageQueueStore = create<MessageQueueStore>()(
    devtools(
        persist(
            (set, get) => {
                const readTarget = (target: MessageQueueTarget) => {
                    const key = getMessageQueueKey(target);
                    const { queuedMessages, sendingIds } = get();
                    return { key, queue: queuedMessages[key] ?? [], sending: sendingIds[key] ?? [] };
                };

                const setQueue = (key: string, queue: QueuedMessage[]): void => {
                    set((state) => ({ queuedMessages: withList(state.queuedMessages, key, queue) }));
                };

                const setSending = (key: string, ids: string[]): void => {
                    set((state) => ({ sendingIds: withList(state.sendingIds, key, ids) }));
                };

                const patchMessage = (target: MessageQueueTarget, messageId: string, patch: Partial<QueuedMessage>): void => {
                    const { key, queue } = readTarget(target);
                    if (!queue.some((message) => message.id === messageId)) return;
                    setQueue(key, queue.map((message) => (message.id === messageId ? { ...message, ...patch } : message)));
                };

                /** Takes a message that is not being sent out of the queue. */
                const takeMessage = (target: MessageQueueTarget, messageId: string): QueuedMessage | null => {
                    const { key, queue, sending } = readTarget(target);
                    const message = queue.find((entry) => entry.id === messageId);
                    if (!message || sending.includes(messageId)) return null;
                    setQueue(key, queue.filter((entry) => entry !== message));
                    return message;
                };

                return {
                    queuedMessages: {},
                    quarantinedLegacyMessages: {},
                    followUpBehavior: DEFAULT_FOLLOW_UP_BEHAVIOR,
                    sendingIds: {},

                    addToQueue: (target, message) => {
                        const { key, queue } = readTarget(target);
                        if (queue.length >= MAX_MESSAGES_PER_QUEUE) return false;
                        if (queue.length === 0 && Object.keys(get().queuedMessages).length >= MAX_QUEUE_TARGETS) return false;
                        const id = `queued-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
                        setQueue(key, [...queue, { ...message, id, createdAt: Date.now() }]);
                        return true;
                    },

                    removeFromQueue: (target, messageId) => {
                        const removed = takeMessage(target, messageId);
                        if (removed) deleteUploads(target, [removed]);
                    },

                    reorderQueue: (target, fromId, toId) => {
                        const { key, queue } = readTarget(target);
                        const fromIndex = queue.findIndex((message) => message.id === fromId);
                        const toIndex = queue.findIndex((message) => message.id === toId);
                        if (fromIndex === -1 || toIndex === -1 || fromIndex === toIndex) return;
                        const next = queue.slice();
                        next.splice(toIndex, 0, ...next.splice(fromIndex, 1));
                        setQueue(key, next);
                    },

                    popToInput: takeMessage,

                    clearQueue: (target) => {
                        const { key, queue, sending } = readTarget(target);
                        const waiting = queue.filter((message) => !sending.includes(message.id) && !message.deliveryAttempt);
                        if (waiting.length === 0) return;
                        deleteUploads(target, waiting);
                        setQueue(key, queue.filter((message) => !waiting.includes(message)));
                    },

                    claimQueuedMessage: (target, messageId) => {
                        const { key, queue, sending } = readTarget(target);
                        const message = queue.find((entry) => entry.id === messageId);
                        if (!message || message.deliveryAttempt || sending.includes(messageId) || !currentEpoch(target)) return null;
                        setSending(key, [...sending, messageId]);
                        return message;
                    },

                    clearSending: (target, messageId) => {
                        const { key, sending } = readTarget(target);
                        if (sending.includes(messageId)) setSending(key, sending.filter((id) => id !== messageId));
                    },

                    markDeliveryAttempt: (target, messageId, kind) => {
                        const streamEpoch = currentEpoch(target);
                        if (!streamEpoch || !readTarget(target).queue.some((message) => message.id === messageId)) return null;
                        const deliveryAttempt = { kind, operationId: messageId, streamEpoch };
                        patchMessage(target, messageId, { deliveryAttempt, sendFailed: undefined });
                        return deliveryAttempt;
                    },

                    markSendFailed: (target, messageId) =>
                        patchMessage(target, messageId, { deliveryAttempt: undefined, sendFailed: true }),

                    releaseRefusedSend: (target, messageId) =>
                        patchMessage(target, messageId, { deliveryAttempt: undefined }),

                    markSendUnconfirmed: (target, messageId, kind) => {
                        const message = readTarget(target).queue.find((entry) => entry.id === messageId);
                        if (!message || message.deliveryAttempt) return;
                        const streamEpoch = getObservedPiStreamEpoch(target.runtimeKey, target.sessionId) ?? undefined;
                        patchMessage(target, messageId, { deliveryAttempt: { kind, operationId: messageId, streamEpoch } });
                    },

                    // One change, so no reader sees a sent message as waiting again.
                    completeQueuedSend: (target, messageId) => {
                        const { key, queue, sending } = readTarget(target);
                        set((state) => ({
                            queuedMessages: withList(state.queuedMessages, key, queue.filter((message) => message.id !== messageId)),
                            sendingIds: withList(state.sendingIds, key, sending.filter((id) => id !== messageId)),
                        }));
                    },

                    getAutoSendCandidate: (target) => {
                        const { queue, sending } = readTarget(target);
                        const next = queue.find((message) => !message.sendFailed || message.deliveryAttempt || sending.includes(message.id));
                        if (!next || next.deliveryAttempt || sending.includes(next.id) || !currentEpoch(target)) return null;
                        return next;
                    },

                    setFollowUpBehavior: (behavior) => {
                        set({ followUpBehavior: behavior });
                        void updateDesktopSettings({ followUpBehavior: behavior });
                    },
                };
            },
            {
                name: 'message-queue-store',
                version: 2,
                storage: createDeferredSafeJSONStorage(),
                partialize: (state) => ({
                    queuedMessages: state.queuedMessages,
                    quarantinedLegacyMessages: state.quarantinedLegacyMessages,
                    followUpBehavior: state.followUpBehavior,
                }),
                migrate: migrateMessageQueueState,
            }
        ),
        {
            name: 'message-queue-store',
        }
    )
);
