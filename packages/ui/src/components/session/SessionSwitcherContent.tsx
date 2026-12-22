import React from 'react';
import { Menu as BaseMenu } from '@base-ui/react/menu';

import { Icon } from '@/components/icon/Icon';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useGlobalSessionStatus, useSessionPendingInput } from '@/sync/sync-context';
import { formatNeedsInputLabel, resolveSessionAttention } from './sidebar/sessionAttention';
import { SessionNeedsInputIndicator } from './sidebar/SessionNeedsInputIndicator';
import { useSwitcherItems, type SwitcherItem } from '@/components/session/sidebar/hooks/useSwitcherItems';
import { useUIStore } from '@/stores/useUIStore';
import { resolveGlobalSessionDirectory } from '@/lib/chat/sessionDirectory';
import { formatSessionCompactDateLabel } from './sidebar/utils';
import { getSessionDisplayTitle } from '@/lib/chat/sessionTitle';
import { GeneratedSessionTitle } from '@/components/session/GeneratedSessionTitle';
import { SessionActivityDuration } from '@/components/session/SessionActivityDuration';
import { SessionUnreadDot } from './sidebar/SessionUnreadDot';
import { useSessionUnseenCount } from '@/sync/notification-store';
import { cn } from '@/lib/utils';

export default function SwitcherContent({ onSelect }: { onSelect: () => void }): React.ReactElement {
  const items = useSwitcherItems(true);
  const openNewSessionDraft = useSessionUIStore((state) => state.openNewSessionDraft);
  const setActiveMainTab = useUIStore((state) => state.setActiveMainTab);

  const handleNewSession = React.useCallback(() => {
    setActiveMainTab('chat');
    onSelect();
    openNewSessionDraft();
  }, [onSelect, openNewSessionDraft, setActiveMainTab]);

  const [expandedParents, setExpandedParents] = React.useState<Set<string>>(new Set());
  const toggleParent = React.useCallback((sessionId: string) => {
    setExpandedParents((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) {
        next.delete(sessionId);
      } else {
        next.add(sessionId);
      }
      return next;
    });
  }, []);

  return (
    <div className="max-h-[60vh] overflow-y-auto">
      <div className="space-y-0.5">
        <BaseMenu.Item
          onClick={handleNewSession}
          className={cn(
            'group relative flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 outline-hidden select-none',
            'data-[highlighted]:bg-interactive-hover hover:bg-interactive-hover',
          )}
        >
          <Icon name="chat-new" className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
          <span className="truncate typography-ui-label font-normal leading-tight text-foreground">
            New session
          </span>
        </BaseMenu.Item>
        {items.length === 0 ? (
          <div className="px-3 py-4 text-center typography-meta text-muted-foreground">No recent sessions</div>
        ) : (
          items.map((item) => (
            <SwitcherNode
              key={item.session.id}
              item={item}
              depth={0}
              expandedParents={expandedParents}
              toggleParent={toggleParent}
              closeDropdown={onSelect}
            />
          ))
        )}
      </div>
    </div>
  );
}

interface SwitcherNodeProps {
  item: SwitcherItem;
  depth: number;
  expandedParents: Set<string>;
  toggleParent: (sessionId: string) => void;
  closeDropdown: () => void;
}

/** A session and, opened, its forks. */
function SwitcherNode(props: SwitcherNodeProps): React.ReactElement {
  const { item, depth, expandedParents } = props;
  return (
    <>
      <SwitcherRow {...props} />
      {expandedParents.has(item.session.id)
        ? item.forks.map((fork) => <SwitcherNode key={fork.session.id} {...props} item={fork} depth={depth + 1} />)
        : null}
    </>
  );
}

function SwitcherRow({ item, depth, expandedParents, toggleParent, closeDropdown }: SwitcherNodeProps): React.ReactElement {
  const { session, projectLabel, branchLabel } = item;
  const isExpanded = expandedParents.has(session.id);
  const currentSessionId = useSessionUIStore((state) => state.currentSessionId);
  const setCurrentSession = useSessionUIStore((state) => state.setCurrentSession);

  const sessionStatus = useGlobalSessionStatus(session.id);
  const unseenCount = useSessionUnseenCount(session.id);
  const pendingInput = useSessionPendingInput(session.id);
  const isActive = currentSessionId === session.id;
  const sessionTitle = getSessionDisplayTitle(session);
  const statusType = sessionStatus?.type ?? 'idle';
  const isStreaming = statusType === 'busy' || statusType === 'retry';
  const attention = resolveSessionAttention({ pendingInput, isStreaming, unseenCount, isActive });
  const showNeedsInput = attention === 'needs-input';
  const needsInputLabel = showNeedsInput && pendingInput
    ? formatNeedsInputLabel(pendingInput.kind, pendingInput.count)
    : null;
  const showUnreadCompleteDot = attention === 'unread';

  const timestamp = session.time?.updated || session.time?.created || Date.now();
  const timeLabel = formatSessionCompactDateLabel(timestamp);

  const handleSelect = () => {
    if (!isActive) setCurrentSession(session.id, resolveGlobalSessionDirectory(session));
    closeDropdown();
  };

  return (
    <BaseMenu.Item
      onClick={(event) => {
        if ((event.target as HTMLElement | null)?.closest('[data-switcher-expand]')) {
          event.preventDefault();
          return;
        }
        handleSelect();
      }}
      data-slot="session-switcher-item"
      className={cn(
        'group relative flex w-full cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 outline-hidden select-none',
        'data-[highlighted]:bg-interactive-hover hover:bg-interactive-hover',
      )}
      style={{ paddingLeft: 8 + depth * 12 }}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <GeneratedSessionTitle
          sessionId={session.id}
          title={sessionTitle}
          className="truncate typography-ui-label font-normal leading-tight text-foreground"
        />
        <div className="flex min-w-0 items-center gap-1.5 truncate text-subtle-foreground leading-tight typography-micro">
          {item.forks.length > 0 ? (
            <span
              role="button"
              tabIndex={-1}
              data-switcher-expand
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                toggleParent(session.id);
              }}
              className="inline-flex h-3 w-3 flex-shrink-0 items-center justify-center rounded text-subtle-foreground hover:text-foreground"
              aria-label={isExpanded ? 'Collapse subsessions' : 'Expand subsessions'}
            >
              {isExpanded ? <Icon name="arrow-down-s" className="h-3 w-3" /> : <Icon name="arrow-right-s" className="h-3 w-3" />}
            </span>
          ) : null}
          <span className="flex-shrink-0">
            {isStreaming ? <SessionActivityDuration sessionId={session.id} running={true} /> : showUnreadCompleteDot ? <SessionUnreadDot label="Session complete" /> : timeLabel}
          </span>
          {projectLabel ? <span className="truncate">{projectLabel}</span> : null}
          {branchLabel ? (
            <span className="inline-flex min-w-0 items-center gap-0.5">
              <Icon name="git-branch" className="h-3 w-3 flex-shrink-0 text-subtle-foreground" />
              <span className="truncate">{branchLabel}</span>
            </span>
          ) : null}
        </div>
      </div>

      {showNeedsInput ? (
        <span className="flex h-3 w-3 flex-shrink-0 items-center justify-center self-center">
          <SessionNeedsInputIndicator label={needsInputLabel ?? 'Needs input'} />
        </span>
      ) : isStreaming ? (
        <span className="flex h-3 w-3 flex-shrink-0 items-center justify-center self-center">
          <span className="h-1.5 w-1.5 rounded-full bg-primary animate-busy-pulse" aria-label="Session active" title="Session active" />
        </span>
      ) : null}
    </BaseMenu.Item>
  );
}
