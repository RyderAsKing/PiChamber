import React from 'react';

import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { copyWithToast } from '@/lib/copyWithToast';
import { cn } from '@/lib/utils';
import { attachContext } from '@/sync/input-store';

import { canAttach } from './pageInspect';
import { previewConsoleGroup, type PreviewConsoleEvent, type PreviewConsoleGroup } from './previewShared';

const FILTERS: Array<[PreviewConsoleGroup | 'all', string]> = [['all', 'All'], ['errors', 'Errors'], ['warnings', 'Warnings'], ['logs', 'Logs']];
const LEVEL_CLASS: Record<PreviewConsoleGroup, string> = {
  errors: 'text-status-error',
  warnings: 'text-status-warning',
  logs: 'text-muted-foreground',
};

/** What the previewed page logged, over the bottom of the page. */
export const PreviewConsole: React.FC<{ pageUrl: string; events: PreviewConsoleEvent[]; onClear: () => void }> = ({ pageUrl, events, onClear }) => {
  const [filter, setFilter] = React.useState<PreviewConsoleGroup | 'all'>('all');
  const shown = filter === 'all' ? events : events.filter((event) => previewConsoleGroup(event) === filter);

  const asText = () => [
    `Preview URL: ${pageUrl}`,
    `Events: ${events.length}`,
    ...events.map((event) => `[${new Date(event.ts).toISOString()}] [${event.level}] ${event.message}${event.details ? `\n${event.details}` : ''}`),
  ].join('\n');

  const attach = () => {
    if (!canAttach('logs')) return;
    attachContext('page-console.md', `These are browser console logs from the dev server running for this project.\n\n${asText()}`);
    toast.success('Preview console attached to chat');
  };

  return (
    <div className="absolute inset-x-3 bottom-3 z-10 max-h-[45%] overflow-hidden rounded-xl border border-border/70 bg-[var(--surface-elevated)] shadow-lg">
      <div className="flex items-center justify-between border-b border-border/50 px-3 py-2">
        <div className="typography-ui-label text-foreground">Preview console</div>
        <div className="flex items-center gap-1">
          <Button type="button" size="xs" variant="ghost" onClick={attach} disabled={events.length === 0}>Attach</Button>
          <Button type="button" size="xs" variant="ghost" onClick={() => void copyWithToast(asText(), 'preview console')} disabled={events.length === 0}>Copy</Button>
          <Button type="button" size="xs" variant="ghost" onClick={onClear} disabled={events.length === 0}>Clear</Button>
        </div>
      </div>
      <div className="flex items-center gap-1 border-b border-border/30 px-3 py-1.5">
        {FILTERS.map(([id, label]) => (
          <Button key={id} type="button" size="xs" variant={filter === id ? 'secondary' : 'ghost'} aria-pressed={filter === id} onClick={() => setFilter(id)}>
            {label}
          </Button>
        ))}
      </div>
      <div className="max-h-64 overflow-auto p-2 typography-code text-xs">
        {shown.length === 0 ? (
          <div className="px-2 py-3 text-muted-foreground">
            {events.length === 0 ? 'No preview console events yet.' : 'No events match this filter.'}
          </div>
        ) : shown.map((event) => (
          <div key={event.id} className="flex gap-2 border-b border-border/30 px-2 py-1 last:border-b-0">
            <span className={cn('shrink-0 uppercase', LEVEL_CLASS[previewConsoleGroup(event)])}>{event.level}</span>
            <span className="min-w-0 break-words text-foreground">{event.message}</span>
          </div>
        ))}
      </div>
    </div>
  );
};
