import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { useDeviceInfo } from '@/lib/device';
import type { PiSessionTreeNode } from '@/lib/pi/protocol';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';
import { usePiSessionSnapshot, usePiSessionStore } from '@/sync/pi-session-context';
import { getFullText, getMessagePreview } from './lib/messagePreview';
import type { ChatMessageEntry } from './lib/turns/types';
import { useMessageHistoryAction } from './message/useMessageHistoryActions';

const SNIPPET_CONTEXT_CHARS = 30;

/** The match with some text around it, or null when there is none. */
const snippetOf = (text: string, query: string): string | null => {
  const at = text.toLowerCase().indexOf(query);
  if (at < 0) return null;
  const start = Math.max(0, at - SNIPPET_CONTEXT_CHARS);
  const end = Math.min(text.length, at + query.length + SNIPPET_CONTEXT_CHARS);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\n/g, ' ')}${end < text.length ? '…' : ''}`;
};

/** The labels Pi keeps for messages, by message. A failed read keeps the ones from before. */
const useLabels = (sessionId: string): ReadonlyMap<string, string> => {
  const store = usePiSessionStore();
  const revision = usePiSessionSnapshot(
    (state) => state.reducer.bySession.get(sessionId)?.sessionTreeRevision ?? 0,
    undefined,
    `session:${sessionId}`,
  );
  const [labels, setLabels] = React.useState<ReadonlyMap<string, string>>(new Map());
  React.useEffect(() => {
    let isCurrent = true;
    const labelled = (nodes: PiSessionTreeNode[]): Array<[string, string]> => nodes.flatMap(({ entryId, label, children }) =>
      [...(label ? [[entryId, label] as [string, string]] : []), ...labelled(children)]);
    store.tree(sessionId).then(({ nodes }) => { if (isCurrent) setLabels(new Map(labelled(nodes))); }, () => {});
    return () => { isCurrent = false; };
  }, [revision, sessionId, store]);
  return labels;
};

/** Lists what the user sent in this session, to go there, take it back, or fork from it. */
export const TimelineDialog: React.FC<{
  sessionId: string;
  messages: ChatMessageEntry[];
  olderHistory: { available: boolean; loading: boolean; load: () => void };
  onGoTo: (messageId: string) => boolean;
}> = ({ sessionId, messages, olderHistory, onGoTo }) => {
  const { isMobile } = useDeviceInfo();
  const close = () => useUIStore.getState().setTimelineDialogOpen(false);
  const labels = useLabels(sessionId);
  const [search, setSearch] = React.useState('');
  const query = search.trim().toLowerCase();
  const rows = React.useMemo(() => messages.flatMap(({ info, parts }) => {
    if (info.role !== 'user') return [];
    const text = query ? snippetOf(getFullText(parts), query) : getMessagePreview(parts) || '[No text content]';
    if (text === null) return [];
    const sentAt = new Date(info.time?.created ?? 0);
    return {
      id: info.id,
      text,
      day: sentAt.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }),
      time: sentAt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }),
    };
  }), [messages, query]);

  // The newest one until another is chosen, or the first match of a search.
  const [chosenId, setChosenId] = React.useState<string | null>(null);
  const chosenIndex = rows.findIndex(({ id }) => id === chosenId);
  const selectedIndex = chosenIndex >= 0 ? chosenIndex : query ? 0 : rows.length - 1;
  const selectedId = rows[selectedIndex]?.id;
  const listRef = React.useRef<HTMLDivElement>(null);
  const rowOf = (id: string | undefined) => listRef.current?.querySelector(`[data-timeline-message-id="${id}"]`);
  const selectedRowRef = React.useRef<HTMLDivElement>(null);
  const showSelected = React.useCallback(() => selectedRowRef.current?.scrollIntoView({ block: 'nearest' }), []);
  React.useEffect(() => { showSelected(); }, [query, showSelected]);
  // The dialog draws its content later than this component runs its first effects.
  const attachList = React.useCallback((list: HTMLDivElement | null) => {
    listRef.current = list;
    if (list) showSelected();
  }, [showSelected]);

  const revert = useMessageHistoryAction('revert', sessionId, selectedId ?? '');
  const fork = useMessageHistoryAction('fork', sessionId, selectedId ?? '');
  const goTo = (id: string) => { if (onGoTo(id)) close(); };
  const onKeyDown = (event: React.KeyboardEvent) => {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!selectedId || (step === 0 && event.key !== 'Enter')) return;
    event.preventDefault();
    if (step === 0) return goTo(selectedId);
    const next = rows[(selectedIndex + step + rows.length) % rows.length].id;
    setChosenId(next);
    rowOf(next)?.scrollIntoView({ block: 'nearest' });
  };

  // Older messages come in above the ones being read, which stay where they are.
  const lengthBefore = React.useRef<number | null>(null);
  const firstId = rows[0]?.id;
  React.useLayoutEffect(() => {
    const list = listRef.current;
    if (list && lengthBefore.current !== null) list.scrollTop += list.scrollHeight - lengthBefore.current;
    lengthBefore.current = null;
  }, [firstId]);
  const loadOlder = () => {
    lengthBefore.current = listRef.current?.scrollHeight ?? null;
    if (selectedId) setChosenId(selectedId);
    // The arrow keys go on from here; the button is about to be disabled.
    listRef.current?.focus();
    olderHistory.load();
  };

  const actionSize = isMobile ? 'default' as const : 'sm' as const;
  const actionClass = isMobile ? 'h-11 w-full justify-center text-base' : undefined;
  return (
    <Dialog open onOpenChange={close}>
      <DialogContent
        className={cn('flex flex-col', isMobile ? 'max-w-full max-h-[85vh] rounded-t-2xl mt-auto' : 'max-w-2xl max-h-[70vh]')}
        // The arrow keys work at once; a phone has no use for them.
        initialFocus={isMobile ? undefined : listRef}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Icon name="time" className="h-5 w-5" />
            Conversation timeline
          </DialogTitle>
          <DialogDescription>
            {isMobile ? 'Tap a message, then choose what to do' : 'Arrow keys to move • Enter to jump'}
          </DialogDescription>
        </DialogHeader>

        {isMobile ? null : (
          <div className="relative mt-2">
            <Icon name="search" className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              placeholder="Search messages..."
              value={search}
              onChange={(event) => { setSearch(event.target.value); setChosenId(null); }}
              onKeyDown={onKeyDown}
              className="w-full pl-9"
            />
          </div>
        )}
        {olderHistory.available ? (
          <div className="flex justify-center py-1">
            <Button
              variant="link"
              size="sm"
              onClick={loadOlder}
              disabled={olderHistory.loading}
              className="h-auto px-1 py-0 text-muted-foreground hover:text-foreground"
            >
              {olderHistory.loading ? <WorkingMark className="size-4" /> : null}
              Load older messages
            </Button>
          </div>
        ) : null}

        <div ref={attachList} tabIndex={0} onKeyDown={onKeyDown} className="flex-1 overflow-y-auto rounded outline-none focus-visible:ring-1 focus-visible:ring-ring" aria-label="Message list">
          {rows.length === 0 ? (
            <p className="py-8 text-center text-muted-foreground">{query ? 'No messages found' : 'No messages in this session yet'}</p>
          ) : null}
          {rows.map(({ id, text, day, time }, index) => {
            const isSelected = index === selectedIndex;
            const label = labels.get(id);
            return (
              <React.Fragment key={id}>
                {day === rows[index - 1]?.day ? null : (
                  <div className="sticky top-0 z-10 flex items-center gap-3 bg-background/95 py-2 backdrop-blur-sm">
                    <div className="h-px flex-1 bg-border/60" />
                    <span className="typography-meta text-muted-foreground">{day}</span>
                    <div className="h-px flex-1 bg-border/60" />
                  </div>
                )}
                <div
                  ref={isSelected ? selectedRowRef : undefined}
                  data-timeline-message-id={id}
                  className={cn(
                    'flex cursor-pointer items-center gap-3 rounded py-1.5 transition-colors',
                    isSelected ? 'bg-interactive-selection text-interactive-selection-foreground' : 'hover:bg-interactive-hover/30',
                  )}
                  // On a phone a tap picks the message for the buttons below.
                  onClick={() => (isMobile ? setChosenId(id) : goTo(id))}
                  onMouseEnter={() => setChosenId(id)}
                >
                  <span className={cn('w-16 shrink-0 text-right typography-meta tabular-nums', isSelected ? 'opacity-70' : 'text-muted-foreground')}>{time}</span>
                  {label ? (
                    <span className="max-w-40 shrink-0 truncate rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 typography-micro text-muted-foreground">
                      {label}
                    </span>
                  ) : null}
                  <p className="min-w-0 flex-1 truncate typography-small">{text}</p>
                </div>
              </React.Fragment>
            );
          })}
        </div>

        {selectedId ? (
          <div className={cn('mt-3 flex gap-2', isMobile && 'flex-col')}>
            {isMobile ? <Button className={actionClass} onClick={() => goTo(selectedId)}>Go to message</Button> : null}
            {([['Revert', 'history', revert], ['Fork', 'git-branch', fork]] as const).map(([name, icon, { run, disabled }]) => (
              <Button
                key={name}
                variant="outline"
                size={actionSize}
                className={actionClass}
                disabled={disabled}
                onClick={() => void run().then((isDone) => { if (isDone) close(); })}
              >
                <Icon name={icon} className="h-4 w-4" />
                {name}
              </Button>
            ))}
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
};
