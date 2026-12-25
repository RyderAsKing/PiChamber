import React from 'react';

import { isLastTurnWorking } from '../lib/turns/assistantWorkingState';
import { settleTurnReply } from '../lib/turns/settleTurnReply';
import { partitionTurnNotices } from '../lib/turns/placeTurnNotices';
import { summarizeTurnActivity } from '../lib/turns/summarizeTurnActivity';
import type { SessionActivity, TurnRecord } from '../lib/turns/types';
import { UserMessage } from '../message/UserMessage';
import TurnActivityRail from './TurnActivityRail';
import TurnAnswer from './TurnAnswer';
import TurnPluginArtifacts from './TurnPluginArtifacts';
import TurnWorkingHeader from './TurnWorkingHeader';
import { useTurnActivityDisclosure } from './turnActivityDisclosure';
import { useTurnArtifacts } from './useTurnArtifacts';

/** Text that so far counts as work is not the answer: a reply can begin with prose and only then call a tool. */
const findAnswerMessageId = ({ summary, activityParts }: TurnRecord): string | undefined => (
    activityParts.some(({ id, kind }) => kind === 'justification' && id === summary.sourcePartId)
        ? undefined
        : summary.sourceMessageId
);

/** A prompt with everything Pi did and said about it. */
export const TurnBlock = React.memo(({ turn: projectedTurn, session }: {
    turn: TurnRecord;
    /** Given to the last turn only. An earlier one is never live. */
    session?: SessionActivity;
}) => {
    const isWorking = session !== undefined && isLastTurnWorking(projectedTurn, session);
    const isAwaitingRecovery = !isWorking && session?.isAwaitingRecovery === true;
    // A turn that may still go on keeps its latest text with the work that
    // follows it. That includes one waiting for the connection, and one that
    // retries: its failed message still holds the stream, so it does not count
    // as working.
    const mayContinue = isWorking
        || session?.isAwaitingRecovery === true
        || (session?.isWorking === true && !session.awaitingPromptEcho);
    const turn = React.useMemo(
        () => (mayContinue ? projectedTurn : settleTurnReply(projectedTurn)),
        [mayContinue, projectedTurn],
    );
    const { turnId, activityParts, assistantMessages } = turn;
    const streamingMessageId = isWorking ? session.streamingMessageId : null;
    const hasActivity = activityParts.length > 0;
    const answerMessageId = findAnswerMessageId(turn);
    const { isExpanded, toggle } = useTurnActivityDisclosure({
        turnId,
        hasActivity,
        isWorking,
        mayContinue,
        // Asked before the reply is settled: a turn that ended on a tool shows
        // it. One that ended on an error does too, also after a full reply.
        endsOnMessageId: assistantMessages.at(-1)?.info.finish === 'error' ? undefined : findAnswerMessageId(projectedTurn),
        holdsReply: turn.foldedReplyPartId !== undefined,
    });

    // With artifacts, the text between tool calls leaves the rail and sits in
    // order with them (TurnPluginArtifacts), so Show all agent responses adds
    // no second copy to the answer.
    const artifacts = useTurnArtifacts(turn);
    const hasArtifacts = artifacts.length > 0;

    // Only a settled turn shows the counts; the live one shows its phase.
    const activitySummary = React.useMemo(
        () => (isWorking || !hasActivity ? undefined : summarizeTurnActivity(activityParts)),
        [activityParts, hasActivity, isWorking],
    );
    // Live notices render where they arrived: among the open rail's rows or
    // among the answers.
    const notices = React.useMemo(() => partitionTurnNotices({
        notices: turn.notices,
        activityParts,
        assistantMessages,
        railOpen: hasActivity && isExpanded,
        finalAnswerMessageId: answerMessageId,
    }), [activityParts, answerMessageId, assistantMessages, hasActivity, isExpanded, turn.notices]);

    return (
        <section className="relative w-full" data-turn-id={turnId}>
            {turn.userMessage.parts.length > 0 ? <UserMessage message={turn.userMessage} /> : null}
            {assistantMessages.length > 0 || isWorking || isAwaitingRecovery ? (
                <TurnWorkingHeader
                    turn={turn}
                    isWorking={isWorking}
                    isAwaitingRecovery={isAwaitingRecovery}
                    isActivityExpanded={isExpanded}
                    onToggleActivity={toggle}
                    activitySummary={activitySummary}
                />
            ) : null}
            {hasActivity ? (
                <TurnActivityRail
                    turn={turn}
                    notices={notices.rail}
                    isExpanded={isExpanded}
                    isWorking={isWorking}
                    streamingMessageId={streamingMessageId}
                    hideText={hasArtifacts}
                />
            ) : null}
            {hasArtifacts ? (
                <TurnPluginArtifacts turn={turn} artifacts={artifacts} streamingMessageId={streamingMessageId} />
            ) : null}
            <TurnAnswer
                turn={turn}
                notices={notices.response}
                revealedPartIds={hasArtifacts ? undefined : turn.revealedPartIds}
                isLastTurn={session !== undefined}
                isAwaitingRecovery={session?.isAwaitingRecovery === true}
                streamingMessageId={streamingMessageId}
            />
        </section>
    );
});

TurnBlock.displayName = 'TurnBlock';
