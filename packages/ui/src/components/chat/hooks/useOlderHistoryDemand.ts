import React from 'react';

import { NEAR_TOP_VIEWS } from './useHeldPrepends';

type OlderHistoryDemandOptions = {
    /** False once nothing older exists, or enough of it already waits folded. */
    wanted: boolean;
    beforeCursor?: string;
    container: HTMLElement | null;
    loadOlder: () => Promise<boolean>;
};

/** Loads a page of older messages while the reader is near the top. */
export const useOlderHistoryDemand = ({
    wanted,
    beforeCursor,
    container,
    loadOlder,
}: OlderHistoryDemandOptions): void => {
    React.useEffect(() => {
        if (!wanted || !beforeCursor || !container) return;
        let requested = false;
        const requestIfNeeded = () => {
            const nearTop = container.scrollTop < container.clientHeight * NEAR_TOP_VIEWS;
            if (requested || !nearTop) return;
            requested = true;
            // A page that arrives brings another cursor, which starts this
            // effect over; one that did not is asked for again on the next scroll.
            void loadOlder().catch(() => undefined).finally(() => { requested = false; });
        };
        container.addEventListener('scroll', requestIfNeeded, { passive: true });
        requestIfNeeded();
        return () => container.removeEventListener('scroll', requestIfNeeded);
    }, [beforeCursor, container, loadOlder, wanted]);
};
