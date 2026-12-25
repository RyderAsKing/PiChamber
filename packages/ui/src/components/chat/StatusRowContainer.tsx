import React from 'react';

import { useAssistantModelName, useAssistantStatus } from '@/hooks/useAssistantStatus';
import { useTabletLayout } from '@/lib/device';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionActivityStartedAt } from '@/sync/session-activity-timing';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { WorkingPlaceholder } from './message/parts/WorkingPlaceholder';

/** Says what Pi is doing below the last message, while it works. */
export const StatusRowContainer: React.FC = React.memo(() => {
    const currentSessionId = useSessionUIStore((state) => state.currentSessionId);
    const { activeModel, isWorking, statusText, isGenericStatus, retryInfo } = useAssistantStatus();
    const modelName = useAssistantModelName(activeModel);
    // Authoritative turn start: pins the working elapsed counter to the real
    // origin (same contract as the tool-call timers) instead of the row's
    // mount time. Leaf subscription — changes once per turn, never per tick.
    const turnStartedAt = useSessionActivityStartedAt(currentSessionId ?? '');
    const isMobile = useUIStore((state) => state.isMobile);
    const { enabled: isTablet } = useTabletLayout();

    if (!isWorking) return null;
    return (
        // On a phone the row would sit flush against the message above.
        <div className={cn('chat-column mb-1 flex min-h-5 items-center overflow-x-hidden py-0.5', isMobile && !isTablet && 'mt-2')}>
            <WorkingPlaceholder
                // A new turn may begin without an idle render between queued
                // prompts. Include the authoritative start so its label returns
                // to Thinking instead of carrying the previous turn's phase.
                key={`${currentSessionId ?? 'no-session'}:${turnStartedAt ?? 'no-start'}`}
                isWorking
                statusText={statusText}
                isGenericStatus={isGenericStatus}
                retryInfo={retryInfo}
                modelName={modelName}
                providerId={activeModel?.providerId ?? null}
                startedAt={turnStartedAt}
            />
        </div>
    );
});

StatusRowContainer.displayName = 'StatusRowContainer';
