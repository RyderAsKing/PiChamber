import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { GeneratedSessionTitle } from '@/components/session/GeneratedSessionTitle';
import { SessionSandboxMark } from '@/components/session/SessionSandboxMark';
import { getSessionDisplayTitle } from '@/lib/chat/sessionTitle';
import { cn } from '@/lib/utils';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSession } from '@/sync/sync-context';
import { MobileHeaderPopover } from './MobileHeaderPopover';
import { MobileSessionMetadataButton } from './MobileSessionMetadata';
import { MobileSessionSwitcher } from './MobileSessionSwitcher';

const iconButtonClass = 'flex size-10 shrink-0 touch-manipulation items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';

/** The phone header: the sessions drawer, the session's title, context usage and the workspace. */
export const MobileHeader: React.FC<{
  onOpenSessions: () => void;
  onOpenWorkspace: () => void;
}> = ({ onOpenSessions, onOpenWorkspace }) => {
  const [popover, setPopover] = React.useState<'usage' | 'sessions' | null>(null);
  const titleRef = React.useRef<HTMLButtonElement>(null);
  const currentSessionId = useSessionUIStore((state) => state.currentSessionId);
  const isDraft = useSessionUIStore((state) => Boolean(state.newSessionDraft?.open));
  const sessionId = isDraft ? null : currentSessionId;
  const session = useSession(sessionId);
  const [shownFor, setShownFor] = React.useState(sessionId);
  if (shownFor !== sessionId) {
    setShownFor(sessionId);
    setPopover(null);
  }

  return (
    <>
      <header
        className="oc-mobile-header relative z-30 flex shrink-0 items-center gap-1 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80"
        style={{ paddingTop: 'var(--oc-safe-area-top, 0px)' }}
      >
        <div className="flex h-[var(--oc-header-height,56px)] w-full items-center gap-1 px-2">
          <button
            type="button"
            className={iconButtonClass}
            aria-label="Open sessions and projects"
            onClick={() => {
              setPopover(null);
              onOpenSessions();
            }}
          >
            <Icon name="list-unordered" className="size-5" />
          </button>

          <button
            ref={titleRef}
            type="button"
            className="flex h-10 min-w-0 flex-1 touch-manipulation items-center gap-1 rounded-lg px-2 py-1.5 text-left transition-colors active:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            aria-label="Open session switcher"
            aria-haspopup="dialog"
            aria-expanded={popover === 'sessions'}
            onClick={() => setPopover(popover === 'sessions' ? null : 'sessions')}
          >
            {sessionId ? (
              <>
                <GeneratedSessionTitle
                  sessionId={sessionId}
                  title={getSessionDisplayTitle(session, 'Untitled session')}
                  className="block min-w-0 truncate typography-ui-label text-foreground"
                />
                <SessionSandboxMark sessionId={sessionId} />
              </>
            ) : (
              <span className="block min-w-0 truncate typography-ui-label text-foreground">New session</span>
            )}
            <Icon
              name="arrow-down-s"
              className={cn('size-4 shrink-0 text-muted-foreground transition-transform duration-150', popover === 'sessions' && 'rotate-180')}
            />
          </button>

          <MobileSessionMetadataButton
            open={popover === 'usage'}
            onOpenChange={(open) => setPopover(open ? 'usage' : null)}
            sessionId={sessionId}
          />

          <button
            type="button"
            className={iconButtonClass}
            aria-label="Open workspace panel"
            onClick={() => {
              setPopover(null);
              onOpenWorkspace();
            }}
          >
            <Icon name="layout-right" className="size-5" />
          </button>
        </div>
      </header>
      <MobileHeaderPopover
        open={popover === 'sessions'}
        onClose={() => setPopover(null)}
        anchorRef={titleRef}
        role="dialog"
        label="Recent sessions"
      >
        <MobileSessionSwitcher onSelect={() => setPopover(null)} />
      </MobileHeaderPopover>
    </>
  );
};
