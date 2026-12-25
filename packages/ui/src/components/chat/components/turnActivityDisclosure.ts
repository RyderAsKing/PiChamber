import React from 'react';
import { useCloseAbove, useContentChange } from '../contentChangeContext';

/**
 * Whether a turn's activity is open. It is open while the turn works, also
 * while Pi writes: only the end of the turn tells an answer from a line said
 * before the next tool. It closes when the turn ends on an answer, unless the
 * person chose otherwise. Once settled only they change it.
 */
export const useTurnActivityDisclosure = ({ hasActivity, isWorking, mayContinue, endsOnMessageId, holdsReply }: {
    hasActivity: boolean;
    isWorking: boolean;
    /** Working, or between two attempts: a retry or a lost connection does not end the turn. */
    mayContinue: boolean;
    /** The message with text that no work follows: the answer, once the turn has ended. */
    endsOnMessageId: string | undefined;
    /** The activity holds the latest text of a turn that may go on, which shows nowhere else. */
    holdsReply: boolean;
}): { isExpanded: boolean; toggle: () => void } => {
    const contentChanged = useContentChange();
    const closeAbove = useCloseAbove();
    const [isExpanded, setIsExpanded] = React.useState((isWorking && hasActivity) || holdsReply);
    const chosenRef = React.useRef(false);

    // A layout effect, so the first tool opens the activity, and the end of
    // the turn closes it, without a frame in between.
    React.useLayoutEffect(() => {
        if (chosenRef.current || !hasActivity) return;
        if (isWorking) setIsExpanded(true);
        else if (isExpanded && !mayContinue && endsOnMessageId !== undefined && closeAbove(endsOnMessageId)) setIsExpanded(false);
    }, [closeAbove, endsOnMessageId, hasActivity, isExpanded, isWorking, mayContinue]);

    const toggle = React.useCallback(() => {
        chosenRef.current = true;
        setIsExpanded((current) => !current);
        contentChanged('structural');
    }, [contentChanged]);

    return { isExpanded, toggle };
};
