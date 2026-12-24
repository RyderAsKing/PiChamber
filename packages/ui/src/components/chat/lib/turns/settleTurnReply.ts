import type { TurnRecord } from './types';

/**
 * Text followed by a tool call or reasoning is progress only while the turn
 * can still say more. Once it has settled, its latest text is the reply even
 * when activity came after it, so it leaves the activity rail for the response
 * body. The projection cannot decide this: every message of a working turn is
 * complete while a tool runs, so the caller must know the turn is not working.
 */
export const settleTurnReply = (turn: TurnRecord): TurnRecord => {
    const replyPartId = turn.foldedReplyPartId;
    if (!replyPartId) {
        return turn;
    }

    const revealedPartIds = new Set(turn.revealedPartIds);
    revealedPartIds.delete(replyPartId);

    return {
        ...turn,
        foldedReplyPartId: undefined,
        activityParts: turn.activityParts.filter((activity) => activity.id !== replyPartId),
        activitySegments: turn.activitySegments
            .map((segment) => ({
                ...segment,
                parts: segment.parts.filter((activity) => activity.id !== replyPartId),
            }))
            .filter((segment) => segment.parts.length > 0),
        revealedPartIds,
    };
};
