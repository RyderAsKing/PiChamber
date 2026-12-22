import React from 'react';

import { toast } from '@/components/ui';
import { useSessionHistoryPagination } from '@/sync/sync-context';

/** One more page of a session's older messages, for a button that asks for it. */
export const useLoadOlderHistory = (sessionId: string | null) => {
    const { hasMoreBefore, loadOlder } = useSessionHistoryPagination(sessionId);
    const [loadingId, setLoadingId] = React.useState<string | null>(null);
    const load = React.useCallback(() => {
        if (!sessionId) return;
        setLoadingId(sessionId);
        void loadOlder()
            .catch(() => toast.error('Older messages could not be loaded. Try again.'))
            .finally(() => setLoadingId((current) => (current === sessionId ? null : current)));
    }, [loadOlder, sessionId]);
    return { available: hasMoreBefore, loading: loadingId !== null && loadingId === sessionId, load };
};
