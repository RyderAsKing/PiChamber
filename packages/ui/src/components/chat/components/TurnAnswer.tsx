import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import type { TextPart } from '@/lib/chat/types';
import { getEntryCreatedAt, splitNoticesByAnchors } from '../lib/turns/placeTurnNotices';
import { subscribeToTurnAssistantRevealRequests } from '../lib/turns/turnAssistantReveal';
import type { ChatMessageEntry, TurnRecord } from '../lib/turns/types';
import { getAssistantError } from '../message/assistantError';
import { AssistantMessage } from '../message/AssistantMessage';
import { ExtensionRow } from './ExtensionRow';

const SHOWN_BATCH = 32;

/**
 * What Pi answered in a turn: the messages with text of their own or an
 * error. Everything else they hold belongs to the activity rail. A settled
 * turn with very many shows the newest ones until asked for the rest.
 */
const TurnAnswer: React.FC<{
    turn: TurnRecord;
    /** Notices that arrived among the answers. Each goes before the first shown message as new as it. */
    notices: ChatMessageEntry[];
    /** Mid-turn text that Show all agent responses shows here as well as in the rail. */
    revealedPartIds?: ReadonlySet<string>;
    isLastTurn: boolean;
    isAwaitingRecovery: boolean;
    streamingMessageId: string | null;
}> = ({ turn, notices, revealedPartIds, isLastTurn, isAwaitingRecovery, streamingMessageId }) => {
    const { turnId, activityParts, assistantMessages } = turn;
    const [shownCount, setShownCount] = React.useState(SHOWN_BATCH);

    const answers = React.useMemo(() => {
        const railPartIds = new Set(activityParts.flatMap(({ id }) => (revealedPartIds?.has(id) ? [] : id)));
        return assistantMessages.flatMap(({ info, parts }) => {
            const texts = parts.filter((part): part is TextPart => (
                part.type === 'text' && !railPartIds.has(part.id) && Boolean((part as TextPart).text?.trim())
            ));
            return texts.length > 0 || getAssistantError(info) ? [{ info, parts: texts }] : [];
        });
    }, [activityParts, assistantMessages, revealedPartIds]);
    const hiddenCount = streamingMessageId ? 0 : Math.max(0, answers.length - shownCount);
    const shown = answers.slice(hiddenCount);

    // A jump to a message (timeline, search) opens what hides it.
    React.useEffect(() => subscribeToTurnAssistantRevealRequests(turnId, (messageId) => {
        const index = answers.findIndex(({ info }) => info.id === messageId);
        if (index >= 0) setShownCount((current) => Math.max(current, answers.length - index));
        return index >= 0;
    }), [answers, turnId]);

    const lastMessageId = assistantMessages.at(-1)?.info.id;
    const split = splitNoticesByAnchors(notices, shown.map((message) => ({
        id: message.info.id,
        createdAt: getEntryCreatedAt(message),
    })));
    const notice = (message: ChatMessageEntry) => <ExtensionRow key={message.info.id} message={message} />;

    return (
        <div className="relative z-0">
            {hiddenCount > 0 ? (
                <div className="chat-message-column flex flex-wrap items-center justify-center gap-2 py-3">
                    <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => setShownCount(shownCount + SHOWN_BATCH)}
                        className="gap-1.5 rounded-full px-3.5"
                    >
                        <Icon name="history" className="size-3.5" />
                        Load earlier response
                    </Button>
                    {hiddenCount > SHOWN_BATCH ? (
                        <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => setShownCount(answers.length)}
                            className="rounded-full px-3.5 text-[var(--surface-mutedForeground)]"
                        >
                            Load full response
                        </Button>
                    ) : null}
                </div>
            ) : null}
            {/* One keyed list, so a notice keeps its row as answers arrive below it. */}
            {shown.flatMap((message) => {
                const { info } = message;
                const endsTurn = info.id === lastMessageId;
                return [
                    ...(split.beforeById.get(info.id) ?? []).map(notice),
                    <AssistantMessage
                        key={info.id}
                        message={message}
                        mutedPartIds={revealedPartIds}
                        thinkingLevel={turn.userMessage.info.variant as string | undefined}
                        isStreaming={info.id === streamingMessageId}
                        endsTurn={endsTurn}
                        isLatest={endsTurn && isLastTurn}
                        // A footer says a turn is done, so it waits for word from the server.
                        isUnsettled={info.id === streamingMessageId
                            || info.error?.name === 'SessionRetry'
                            || (endsTurn && isAwaitingRecovery)}
                    />,
                ];
            })}
            {split.trailing.map(notice)}
        </div>
    );
};

export default React.memo(TurnAnswer);
