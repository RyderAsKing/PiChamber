import React from 'react';

type OlderHistoryDemandOptions = {
    /** False once nothing older exists, or enough of it already waits folded. */
    wanted: boolean;
    beforeCursor?: string;
    resolveScrollContainer: () => HTMLDivElement | null;
    loadOlder: () => Promise<boolean>;
};

const HISTORY_PREPEND_NEAR_TOP_VIEWPORTS = 1.5;

/** Loads a page of older messages while the reader is near the top. */
export const useOlderHistoryDemand = ({
    wanted,
    beforeCursor,
    resolveScrollContainer,
    loadOlder,
}: OlderHistoryDemandOptions): void => {
    React.useEffect(() => {
        const container = resolveScrollContainer();
        if (!wanted || !beforeCursor || !container) return;
        let requested = false;
        const requestIfNeeded = () => {
            const nearTop = container.scrollTop < container.clientHeight * HISTORY_PREPEND_NEAR_TOP_VIEWPORTS;
            if (requested || !nearTop) return;
            requested = true;
            // A page that arrives brings another cursor, which starts this
            // effect over; one that did not is asked for again on the next scroll.
            void loadOlder().catch(() => undefined).finally(() => { requested = false; });
        };
        container.addEventListener('scroll', requestIfNeeded, { passive: true });
        requestIfNeeded();
        return () => container.removeEventListener('scroll', requestIfNeeded);
    }, [beforeCursor, loadOlder, resolveScrollContainer, wanted]);
};
