import React from 'react';
import { projectTurnRecords } from '../lib/turns/projectTurnRecords';
import type { ChatMessageEntry, TurnProjectionResult, TurnRecord } from '../lib/turns/types';
import { buildProjectionCacheKey, getCachedProjection, setCachedProjection } from '../lib/turns/turnProjectionCache';
import { streamPerfMeasure } from '@/stores/utils/streamDebug';

interface UseTurnRecordsOptions {
    sessionKey?: string;
    /** Show all agent responses; see projectTurnActivity. */
    revealAll: boolean;
}

export interface TurnRecordsResult {
    projection: TurnProjectionResult;
    staticTurns: TurnProjectionResult['turns'];
    streamingTurn: TurnProjectionResult['turns'][number] | undefined;
}

export const useTurnRecords = (
    messages: ChatMessageEntry[],
    options: UseTurnRecordsOptions,
): TurnRecordsResult => {
    const previousProjectionRef = React.useRef<TurnProjectionResult | null>(null);
    const staticTurnsRef = React.useRef<TurnRecord[]>([]);
    const previousSessionKeyRef = React.useRef<string | undefined>(options.sessionKey);
    const { sessionKey, revealAll } = options;
    const previousRevealAllRef = React.useRef(revealAll);

    if (previousSessionKeyRef.current !== sessionKey || previousRevealAllRef.current !== revealAll) {
        previousSessionKeyRef.current = sessionKey;
        previousRevealAllRef.current = revealAll;
        previousProjectionRef.current = null;
        staticTurnsRef.current = [];
    }

    const projection = React.useMemo(() => {
        const cacheKey = buildProjectionCacheKey(sessionKey ?? '', messages, revealAll);
        const cached = getCachedProjection(cacheKey);
        if (cached) {
            previousProjectionRef.current = cached;
            return cached;
        }

        return streamPerfMeasure('ui.turns.projection_ms', () => {
            const nextProjection = projectTurnRecords(messages, {
                previousProjection: previousProjectionRef.current,
                revealAll,
            });
            previousProjectionRef.current = nextProjection;

            setCachedProjection(cacheKey, nextProjection);

            return nextProjection;
        });
    }, [messages, sessionKey, revealAll]);

    const staticTurns = React.useMemo(() => {
        const nextStatic = projection.turns.length <= 1
            ? []
            : projection.turns.slice(0, -1);
        const previousStatic = staticTurnsRef.current;

        if (previousStatic.length === nextStatic.length) {
            let isSame = true;
            for (let index = 0; index < nextStatic.length; index += 1) {
                if (previousStatic[index] !== nextStatic[index]) {
                    isSame = false;
                    break;
                }
            }
            if (isSame) {
                return previousStatic;
            }
        }

        staticTurnsRef.current = nextStatic;
        return nextStatic;
    }, [projection.turns]);

    const streamingTurn = projection.turns.at(-1);

    return {
        projection,
        staticTurns,
        streamingTurn,
    };
};
