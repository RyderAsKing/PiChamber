import type { SessionActivity, TurnRecord } from './types';

export const isSessionAssistantWorking = (options: {
    connection: 'loading' | 'ready' | 'unavailable' | 'error';
    authoritativeWorking: boolean;
    hasPendingAssistant: boolean;
}): boolean =>
    options.connection === 'ready'
    && (options.authoritativeWorking || options.hasPendingAssistant);

/**
 * Chat working presentation for the selected session. Retained reducer and
 * catalog state is only *verified* while the transport is ready and not in a
 * native resume probe. Otherwise work it last observed (busy/retry, an
 * unfinished assistant, or a retained stream id) is `isAwaitingRecovery`:
 * shown as reconnecting, never as current work with a running timer, and
 * never settled into a completed turn until authoritative state returns.
 */
export const resolveSessionWorkingPresentation = (options: {
    connection: 'loading' | 'ready' | 'unavailable' | 'error';
    transportUncertain: boolean;
    authoritativeWorking: boolean;
    hasPendingAssistant: boolean;
    hasRetainedStream: boolean;
}): { isWorking: boolean; isAwaitingRecovery: boolean } => {
    const verified = options.connection === 'ready' && !options.transportUncertain;
    const lastObservedWorking = options.authoritativeWorking || options.hasPendingAssistant;
    return {
        isWorking: verified && lastObservedWorking,
        isAwaitingRecovery: !verified && (lastObservedWorking || options.hasRetainedStream),
    };
};

/**
 * Whether the last turn is what the session is working on: it holds the reply
 * being written, or nothing does and no newer prompt is on its way. A turn
 * that steers the agent counts before its own reply starts.
 */
export const isLastTurnWorking = (
    { assistantMessages, isStreaming, isSteering }: Pick<TurnRecord, 'assistantMessages' | 'isStreaming' | 'isSteering'>,
    { isWorking, awaitingPromptEcho, streamingMessageId }: SessionActivity,
): boolean => {
    if (isStreaming && assistantMessages.some(({ info }) => info.id === streamingMessageId)) return true;
    return isWorking && !awaitingPromptEcho && (isSteering || !streamingMessageId);
};
