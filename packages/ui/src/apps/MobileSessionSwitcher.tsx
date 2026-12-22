import React from 'react';

import { SessionActivityDuration } from '@/components/session/SessionActivityDuration';
import { GeneratedSessionTitle } from '@/components/session/GeneratedSessionTitle';
import { SessionNeedsInputIndicator, SessionUnreadDot } from '@/components/session/sidebar/SessionDots';
import { useSessionAttention } from '@/components/session/sidebar/hooks/useSessionAttention';
import { useSwitcherItems, type SwitcherItem } from '@/components/session/sidebar/hooks/useSwitcherItems';
import { formatSessionCompactDateLabel } from '@/components/session/sidebar/utils';
import { resolveGlobalSessionDirectory } from '@/lib/chat/sessionDirectory';
import { getSessionDisplayTitle } from '@/lib/chat/sessionTitle';
import { cn } from '@/lib/utils';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useSessionUIStore } from '@/sync/session-ui-store';

const RECENT_SESSIONS_LIMIT = 10;

const SwitcherRow: React.FC<{ item: SwitcherItem; onSelect: () => void }> = ({ item: { session, projectId, projectLabel, branchLabel }, onSelect }) => {
  const active = useSessionUIStore((state) => state.currentSessionId === session.id);
  const { isWorking, isUnread, needsInput } = useSessionAttention(session.id, active);
  const meta = [projectLabel, branchLabel].filter(Boolean).join(' · ');

  return (
    <button
      type="button"
      className={cn(
        'flex w-full touch-manipulation items-center gap-3 rounded-xl px-2.5 py-2 text-left transition-colors active:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary',
        active && 'bg-[color-mix(in_srgb,var(--primary)_10%,transparent)]',
      )}
      onClick={() => {
        if (projectId) useProjectsStore.getState().setActiveProjectIdOnly(projectId);
        useSessionUIStore.getState().setCurrentSession(session.id, resolveGlobalSessionDirectory(session));
        onSelect();
      }}
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <GeneratedSessionTitle
          sessionId={session.id}
          title={getSessionDisplayTitle(session, 'Untitled session')}
          className={cn('block truncate typography-ui-label', active ? 'text-primary' : 'text-foreground')}
        />
        {meta ? <span className="block truncate typography-micro text-muted-foreground">{meta}</span> : null}
      </span>
      {needsInput ? <SessionNeedsInputIndicator label={needsInput} />
        : isWorking ? <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden />
          : isUnread ? <SessionUnreadDot /> : null}
      {isWorking ? (
        <SessionActivityDuration sessionId={session.id} running className="typography-micro" />
      ) : needsInput || isUnread ? null : (
        <span className="shrink-0 typography-micro text-muted-foreground tabular-nums">
          {formatSessionCompactDateLabel(session.time?.updated ?? session.time?.created ?? 0)}
        </span>
      )}
    </button>
  );
};

/** The newest sessions, listed under the phone header when its title is tapped. */
export const MobileSessionSwitcher: React.FC<{ onSelect: () => void }> = ({ onSelect }) => {
  const items = useSwitcherItems(true, RECENT_SESSIONS_LIMIT);
  if (items.length === 0) {
    return <p className="px-3 py-6 text-center typography-small text-muted-foreground">No recent sessions</p>;
  }
  return (
    <div className="space-y-0.5">
      {items.map((item) => <SwitcherRow key={item.session.id} item={item} onSelect={onSelect} />)}
    </div>
  );
};
