import React from 'react';
import { useContentChange } from '../contentChangeContext';

/**
 * Whether a turn's activity is open. While the turn works it opens by itself,
 * closes when the answer starts, and opens again when that text turns out to
 * lead to more work, unless the person chose otherwise. Once settled only
 * they change it.
 */
export const useTurnActivityDisclosure = ({ hasActivity, isWorking, hasAnswer, holdsReply }: {
    hasActivity: boolean;
    isWorking: boolean;
    hasAnswer: boolean;
    /** The activity holds the latest text of a turn that may go on, which shows nowhere else. */
    holdsReply: boolean;
}): { isExpanded: boolean; toggle: () => void } => {
    const contentChanged = useContentChange();
    const [isExpanded, setIsExpanded] = React.useState((isWorking && hasActivity && !hasAnswer) || holdsReply);
    const chosenRef = React.useRef(false);
    const hadAnswerRef = React.useRef(hasAnswer);

    // A layout effect, so the answer's first words close the activity without
    // a frame in between.
    React.useLayoutEffect(() => {
        const answerStarted = hasAnswer && !hadAnswerRef.current;
        hadAnswerRef.current = hasAnswer;
        if (!hasActivity || !isWorking) return;
        if (answerStarted) chosenRef.current = false;
        if (!chosenRef.current) setIsExpanded(!hasAnswer);
    }, [hasActivity, hasAnswer, isWorking]);

    const toggle = React.useCallback(() => {
        chosenRef.current = true;
        setIsExpanded((current) => !current);
        contentChanged('structural');
    }, [contentChanged]);

    return { isExpanded, toggle };
};
