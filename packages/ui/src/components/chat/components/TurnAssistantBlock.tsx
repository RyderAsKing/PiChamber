import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { subscribeToTurnAssistantRevealRequests } from '../lib/turns/turnAssistantReveal';
import { assistantSlotPropsEqual } from './assistantSlotMemo';
import type { ChatMessageEntry } from '../lib/turns/types';
import { getEntryCreatedAt, splitNoticesByAnchors } from '../lib/turns/placeTurnNotices';
import { getAssistantError } from '../message/chatMessageTextContent';
import {
    filterAssistantFinalParts,
    filterRenderableAssistantParts,
    filterVisibleParts,
} from '../message/partUtils';

interface TurnAssistantBlockProps {
    turnId: string;
    assistantMessages: ChatMessageEntry[];
    renderMessage: (message: ChatMessageEntry) => React.ReactNode;
    deferEarlierMessages: boolean;
    /** Activity part ids projected to the turn rail. The response block mounts
     * only records with final response content; activity records are owned by
     * TurnActivityRail. */
    activityPartIds: ReadonlySet<string>;
    /** Notices placed among the response by `partitionTurnNotices`, in
     * arrival order. Each renders before the first shown message created at
     * or after it. */
    notices?: ChatMessageEntry[];
    /** Messages whose mid-turn responses the reveal switch lifted out of the
     *  rail. They render in a quieter style so the final answer stays
     *  easy to find. */
    revealedMessageIds?: ReadonlySet<string>;
}

const EMPTY_BLOCK_NOTICES: ChatMessageEntry[] = [];

const hasFinalResponseContent = (
    message: ChatMessageEntry,
    activityPartIds: ReadonlySet<string>,
): boolean => {
    const errorText = getAssistantError(message.info)?.text;
    if (typeof errorText === 'string' && errorText.trim().length > 0) {
        return true;
    }
    const visibleParts = filterVisibleParts(message.parts);
    const finalParts = filterAssistantFinalParts(visibleParts, activityPartIds, message.info.id);
    return filterRenderableAssistantParts(finalParts).length > 0;
};

const INITIAL_ASSISTANT_MESSAGE_COUNT = 32;
const ASSISTANT_MESSAGE_REVEAL_BATCH = 32;

/**
 * Keep settled giant turns off the initial interaction path. The first
 * assistant record preserves the response header; the newest records preserve
 * the session tail. Earlier records mount only when requested.
 */
const TurnAssistantBlock: React.FC<TurnAssistantBlockProps> = ({
    turnId,
    assistantMessages,
    renderMessage,
    deferEarlierMessages,
    activityPartIds,
    notices = EMPTY_BLOCK_NOTICES,
    revealedMessageIds,
}) => {
    const [revealedCount, setRevealedCount] = React.useState(INITIAL_ASSISTANT_MESSAGE_COUNT);
    const firstMessage = assistantMessages[0];
    const finalResponseMessages = React.useMemo(
        () => assistantMessages.filter((message) => hasFinalResponseContent(message, activityPartIds)),
        [activityPartIds, assistantMessages],
    );
    const finalTailMessages = React.useMemo(
        () => finalResponseMessages.filter((message) => message !== firstMessage),
        [finalResponseMessages, firstMessage],
    );
    const shouldDefer = deferEarlierMessages
        && finalResponseMessages.length > INITIAL_ASSISTANT_MESSAGE_COUNT;
    const visibleTailCount = shouldDefer
        ? Math.max(0, revealedCount - 1)
        : finalTailMessages.length;
    const visibleTail = visibleTailCount >= finalTailMessages.length
        ? finalTailMessages
        : finalTailMessages.slice(-visibleTailCount);
    const hiddenFinalCount = finalTailMessages.length - visibleTail.length;

    React.useEffect(() => {
        setRevealedCount(INITIAL_ASSISTANT_MESSAGE_COUNT);
    }, [turnId]);

    // Timeline and search navigation use MessageList's imperative handle. Keep
    // that behavior working even when their target is behind this local gate.
    React.useEffect(() => subscribeToTurnAssistantRevealRequests(turnId, (messageId) => {
        if (firstMessage?.info.id === messageId) return true;
        const finalIndex = finalTailMessages.findIndex((message) => message.info.id === messageId);
        if (finalIndex < 0) return false;
        const visibleStart = finalTailMessages.length - visibleTail.length;
        if (!shouldDefer || finalIndex >= visibleStart) return true;

        setRevealedCount((current) => Math.max(
            current,
            finalTailMessages.length - finalIndex + 1,
        ));
        return true;
    }), [finalTailMessages, firstMessage, shouldDefer, turnId, visibleTail.length]);

    const loadEarlier = React.useCallback(() => {
        setRevealedCount((current) => Math.min(
            finalTailMessages.length + 1,
            current + ASSISTANT_MESSAGE_REVEAL_BATCH,
        ));
    }, [finalTailMessages.length]);

    const loadAll = React.useCallback(() => {
        setRevealedCount(finalTailMessages.length + 1);
    }, [finalTailMessages.length]);

    const isDeferring = shouldDefer && hiddenFinalCount > 0;
    const shownTail = isDeferring ? visibleTail : finalTailMessages;
    // Notices split over the shown messages only, so one that belongs among
    // deferred messages shows before the first shown later one.
    const noticeSplit = React.useMemo(() => {
        if (notices.length === 0) return null;
        const shown = firstMessage ? [firstMessage, ...shownTail] : shownTail;
        return splitNoticesByAnchors(notices, shown.map((message) => ({
            id: message.info.id,
            createdAt: getEntryCreatedAt(message),
        })));
    }, [firstMessage, notices, shownTail]);

    // Notices and messages share one keyed list (see TurnActivityRail), so a
    // notice keeps its row as later messages arrive below it.
    const membershipOf = (message: ChatMessageEntry): string => message.parts
        .map((part, partIndex) => (
            activityPartIds.has(part.id ?? `${message.info.id}-part-${partIndex}-${part.type}`) ? '1' : '0'
        ))
        .join('');

    const renderSlots = (messages: readonly ChatMessageEntry[], withTrailing: boolean): React.ReactNode[] => {
        const rows: React.ReactNode[] = [];
        for (const message of messages) {
            noticeSplit?.beforeById.get(message.info.id)?.forEach((notice) => {
                rows.push(<AssistantSlot key={notice.info.id} message={notice} renderMessage={renderMessage} membership={membershipOf(notice)} />);
            });
            const slot = <AssistantSlot message={message} renderMessage={renderMessage} membership={membershipOf(message)} />;
            rows.push(revealedMessageIds?.has(message.info.id)
                ? <div key={message.info.id} className="oc-revealed-turn-response">{slot}</div>
                : <React.Fragment key={message.info.id}>{slot}</React.Fragment>);
        }
        if (withTrailing) {
            noticeSplit?.trailing.forEach((notice) => {
                rows.push(<AssistantSlot key={notice.info.id} message={notice} renderMessage={renderMessage} membership={membershipOf(notice)} />);
            });
        }
        return rows;
    };

    if (!isDeferring) {
        return (
            <div className="relative z-0">
                {renderSlots(firstMessage ? [firstMessage, ...finalTailMessages] : finalTailMessages, true)}
            </div>
        );
    }

    const showLoadAll = hiddenFinalCount > ASSISTANT_MESSAGE_REVEAL_BATCH;

    return (
        <div className="relative z-0">
            {renderSlots(firstMessage ? [firstMessage] : [], false)}
            <div className="chat-message-column flex flex-wrap items-center justify-center gap-2 py-3">
                <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={loadEarlier}
                    aria-label="Load earlier response"
                    className="gap-1.5 rounded-full px-3.5"
                >
                    <Icon name="history" className="size-3.5" />
                    Load earlier response
                </Button>
                {showLoadAll ? (
                    <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={loadAll}
                        aria-label="Load full response"
                        className="rounded-full px-3.5 text-[var(--surface-mutedForeground)]"
                    >
                        Load full response
                    </Button>
                ) : null}
            </div>
            {renderSlots(visibleTail, true)}
        </div>
    );
};

const AssistantSlot = React.memo(function AssistantSlot({
    message,
    renderMessage,
}: {
    message: ChatMessageEntry;
    renderMessage: (message: ChatMessageEntry) => React.ReactNode;
    /** This message's own activity membership, so the memo skips only when
     *  nothing about this message moved. */
    membership: string;
}) {
    return renderMessage(message);
}, assistantSlotPropsEqual);

export default React.memo(TurnAssistantBlock);
