import React from 'react';
import { RecentMap } from '@/lib/recentMap';
import { streamPerfMeasure } from '@/stores/utils/streamDebug';
import { projectTurnRecords } from '../lib/turns/projectTurnRecords';
import type { ChatMessageEntry, TurnProjectionResult, TurnRecord } from '../lib/turns/types';

/** The turns of sessions seen lately: only a turn that changed is made again. */
const projections = new RecentMap<TurnProjectionResult>(4);

export const useTurnRecords = (messages: ChatMessageEntry[], sessionId: string, revealAll: boolean) => {
    const projection = React.useMemo(() => streamPerfMeasure('ui.turns.projection_ms', () => {
        const key = `${revealAll}:${sessionId}`;
        const next = projectTurnRecords(messages, { previousProjection: projections.get(key), revealAll });
        projections.set(key, next);
        return next;
    }), [messages, revealAll, sessionId]);

    // The same list while only the last turn changes, as it does for each word of a reply.
    const earlier = React.useRef<TurnRecord[]>([]);
    const earlierTurns = React.useMemo(() => {
        const next = projection.turns.slice(0, -1);
        const isSame = next.length === earlier.current.length && next.every((turn, index) => turn === earlier.current[index]);
        if (!isSame) earlier.current = next;
        return earlier.current;
    }, [projection.turns]);

    return { ungroupedMessageIds: projection.ungroupedMessageIds, earlierTurns, lastTurn: projection.turns.at(-1) };
};
