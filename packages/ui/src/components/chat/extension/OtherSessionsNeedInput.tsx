import * as React from 'react';

import { SessionNeedsInputIndicator } from '@/components/session/sidebar/SessionDots';
import { formatNeedsInputLabel } from '@/components/session/sidebar/sessionAttention';
import { Button } from '@/components/ui/button';
import { getSessionDisplayTitle } from '@/lib/chat/sessionTitle';
import { liveSessionRecordToUiSession, type SessionNeedingInput } from '@/sync/pi-session-catalog';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { useSessionUIStore } from '@/sync/session-ui-store';

const MAX_SHOWN = 3;

const Row: React.FC<{ session: SessionNeedingInput }> = ({ session: { sessionId, directory, pending } }) => {
  const setCurrentSession = useSessionUIStore((state) => state.setCurrentSession);
  const title = usePiSessionSnapshot((state) => {
    const record = state.catalog.byId.get(sessionId);
    return record ? getSessionDisplayTitle(liveSessionRecordToUiSession(record), 'Untitled session') : 'Untitled session';
  }, Object.is, 'catalog', sessionId);
  const label = formatNeedsInputLabel(pending.kind, pending.count);
  return (
    <li className="flex min-h-[44px] items-center gap-2 px-2 py-1">
      <SessionNeedsInputIndicator label={label} />
      <span className="min-w-0 flex-1 truncate text-sm text-foreground" title={`${title} \u2014 ${label}`}>{title}</span>
      {pending.count > 1 ? (
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{`${pending.count} requests`}</span>
      ) : null}
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => void setCurrentSession(sessionId, directory)}
        aria-label={`Open ${title}`}
      >
        Open
      </Button>
    </li>
  );
};

/**
 * The other sessions waiting on the user, longest wait first. Shown even when
 * the session on screen asks nothing, so a wait is seen on opening the app.
 */
export const OtherSessionsNeedInput: React.FC<{ sessions: ReadonlyArray<SessionNeedingInput> }> = ({ sessions }) => (
  <div
    role="region"
    aria-label="Other sessions need input"
    className="overflow-hidden rounded-xl border border-border/80 bg-card p-1.5 shadow-md"
  >
    <ul className="flex flex-col">
      {sessions.slice(0, MAX_SHOWN).map((session) => <Row key={session.sessionId} session={session} />)}
    </ul>
    {sessions.length > MAX_SHOWN ? (
      <p className="px-2 pb-1 text-xs text-muted-foreground">{`+${sessions.length - MAX_SHOWN} more`}</p>
    ) : null}
  </div>
);
