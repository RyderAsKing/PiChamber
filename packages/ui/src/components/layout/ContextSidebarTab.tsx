import React from 'react';

import { WorkerHighlightedCode } from '@/components/code/WorkerHighlightedCode';
import { Icon } from '@/components/icon/Icon';
import { GeneratedSessionTitle } from '@/components/session/GeneratedSessionTitle';
import { useContextUsage } from '@/hooks/useContextUsage';
import { useTransientValue } from '@/hooks/useTransientValue';
import { getSessionDisplayTitle } from '@/lib/chat/sessionTitle';
import type { Part, SessionMessageRecord } from '@/lib/chat/types';
import { copyTextToClipboard } from '@/lib/clipboard';
import { formatDateTimeForPreference } from '@/lib/timeFormat';
import { useConfigStore } from '@/stores/useConfigStore';
import { useUIStore } from '@/stores/useUIStore';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSession, useSessionMessageRecords } from '@/sync/sync-context';

const cardClass = 'rounded-lg bg-[var(--surface-elevated)]/70';
const JSON_STYLE = { margin: 0, padding: '0.75rem', background: 'transparent', fontSize: 'var(--text-micro)', lineHeight: '1.35' };

const count = (value: number): string => value.toLocaleString('en-US');

const money = (value: number): string => {
  const digits = value > 0 && value < 0.01 ? 4 : 2;
  return value.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits });
};

const lengthOf = (value: unknown): number => {
  if (value === undefined || value === null) return 0;
  return typeof value === 'string' ? value.length : JSON.stringify(value).length;
};

const textOf = (parts: Part[]): string => parts
  .map((part) => ((part.type === 'text' || part.type === 'reasoning') && typeof part.text === 'string' ? part.text : ''))
  .join('');

/** What a raw message is, on one line. */
const summarize = ({ info, parts }: SessionMessageRecord): string => {
  if (info.role === 'user') {
    const text = textOf(parts).replace(/\s+/g, ' ').trim();
    return text || `${parts.length} ${parts.length === 1 ? 'attachment' : 'attachments'}`;
  }
  const kinds = new Set(parts.map((part) => (part.type === 'tool' ? String(part.tool ?? 'tool').toLowerCase() : part.type)));
  return [...kinds].join(' + ') || '—';
};

const Stat: React.FC<{ label: string; value: string; className?: string }> = ({ label, value, className }) => (
  <div className={className}>
    <div className="typography-micro text-subtle-foreground">{label}</div>
    <div className="mt-0.5 typography-ui-label tabular-nums text-foreground">{value}</div>
  </div>
);

const RawMessage: React.FC<{ record: SessionMessageRecord }> = ({ record }) => {
  const { info, parts } = record;
  const timeFormat = useUIStore((state) => state.timeFormatPreference);
  const [open, setOpen] = React.useState(false);
  const { value: copied, show: showCopied } = useTransientValue(false, 2000);
  const json = open ? JSON.stringify({ info, parts }, null, 2) : '';
  const usage = info.usage as { input: number; output: number } | undefined;

  return (
    <div className={`overflow-hidden ${cardClass}`}>
      <button
        type="button"
        className="flex w-full items-center gap-3 whitespace-nowrap px-3 py-1.5 text-left typography-micro text-muted-foreground hover:bg-[var(--interactive-hover)]"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className="min-w-0 flex-1 truncate">
          {info.role === 'assistant' ? null : <span className="typography-ui-label text-foreground">{info.role}: </span>}
          {summarize(record)}
        </span>
        {usage ? <span className="tabular-nums">{count(usage.input)} / {count(usage.output)}</span> : null}
        <span className="tabular-nums">
          {info.time?.created ? formatDateTimeForPreference(info.time.created, timeFormat, { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '-'}
        </span>
      </button>
      {open ? (
        <div className="group relative border-t border-[var(--surface-subtle)] bg-[var(--surface-background)]">
          <button
            type="button"
            className="absolute right-3 top-1 z-10 rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-interactive-hover/60 hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
            onClick={() => { void copyTextToClipboard(json).then((result) => { if (result.ok) showCopied(true); }); }}
            aria-label={copied ? 'Copied' : 'Copy JSON'}
            title={copied ? 'Copied' : 'Copy'}
          >
            <Icon name={copied ? 'check' : 'file-copy'} className="size-3.5" />
          </button>
          <div className="max-h-[26rem] overflow-auto">
            <WorkerHighlightedCode language="json" code={json} style={JSON_STYLE} wrap />
          </div>
        </div>
      ) : null}
    </div>
  );
};

/** Characters sent and received by each side of the conversation, the only measure Pi gives of what fills the window. */
const useMakeup = (sessionId: string, records: readonly SessionMessageRecord[]) => {
  // Records leave long tool output out, so tools are measured on the session itself.
  const parts = usePiSessionSnapshot((state) => state.reducer.bySession.get(sessionId)?.parts, undefined, `session:${sessionId}`);
  return React.useMemo(() => {
    const sizeFrom = (role: string) => records.reduce((sum, { info, parts: own }) => sum + (info.role === role ? textOf(own).length : 0), 0);
    let tools = 0;
    for (const { tool } of parts?.values() ?? []) {
      if (tool) tools += lengthOf(tool.input) + lengthOf(tool.output ?? tool.error);
    }
    const sides = [
      { label: 'User', size: sizeFrom('user'), color: 'var(--status-success)' },
      { label: 'Assistant', size: sizeFrom('assistant'), color: 'var(--primary-base)' },
      { label: 'Tool calls', size: tools, color: 'var(--status-warning)' },
    ];
    const total = sides.reduce((sum, side) => sum + side.size, 0) || 1;
    return sides.map((side) => ({ ...side, percent: (side.size / total) * 100 }));
  }, [parts, records]);
};

const SessionContext: React.FC<{ sessionId: string }> = ({ sessionId }) => {
  const timeFormat = useUIStore((state) => state.timeFormatPreference);
  const session = useSession(sessionId);
  const records = useSessionMessageRecords(sessionId);
  const context = useContextUsage(sessionId);
  const makeup = useMakeup(sessionId, records);
  const providers = useConfigStore((state) => state.providers);
  const provider = providers.find((entry) => entry.id === context?.model?.providerID);
  const model = provider?.models.find((entry) => entry.id === context?.model?.modelID);
  const created = session?.time?.created ?? records[0]?.info.time?.created;
  const usage = context?.usage;
  const percentage = context?.percentage ?? 0;
  const byRole = (role: string) => records.filter(({ info }) => info.role === role);

  return (
    <div className="h-full overflow-y-auto bg-background">
      <div className="mx-auto w-full max-w-[52rem] space-y-5 px-5 py-6">
        <div>
          <h2 className="truncate typography-ui-header font-semibold text-foreground">
            <GeneratedSessionTitle sessionId={sessionId} title={getSessionDisplayTitle(session)} />
          </h2>
          <div className="mt-1 typography-micro text-subtle-foreground">
            {[
              context?.model ? `${provider?.name ?? context.model.providerID} / ${model?.name ?? context.model.modelID}` : null,
              created ? formatDateTimeForPreference(created, timeFormat, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : null,
            ].filter(Boolean).join(' · ')}
          </div>
        </div>

        <div className={`px-4 py-3.5 ${cardClass}`}>
          <div className="flex items-baseline justify-between typography-micro">
            <span className="text-muted-foreground">Context</span>
            <span className="tabular-nums text-subtle-foreground">
              {count(context?.tokens ?? 0)}{context?.contextLimit ? ` / ${count(context.contextLimit)}` : ''}
            </span>
          </div>
          <div className="mt-2.5 h-1 overflow-hidden rounded-full bg-[var(--surface-subtle)]">
            <div
              className="h-full rounded-full transition-[width] duration-300"
              style={{ width: `${percentage}%`, backgroundColor: percentage > 80 ? 'var(--status-warning)' : 'var(--primary-base)' }}
            />
          </div>
          <div className="mt-1.5 typography-micro font-medium tabular-nums text-foreground/80">
            {context && context.percentage === null ? 'Limit unknown for this model' : `${percentage.toFixed(1)}% used`}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          {[
            ['Messages', count(records.length)],
            ['User', count(byRole('user').length)],
            ['Assistant', count(byRole('assistant').length)],
            ['Cost', money(records.reduce((sum, { info }) => sum + (typeof info.cost === 'number' ? info.cost : 0), 0))],
          ].map(([label, value]) => <Stat key={label} label={label} value={value} className={`px-3 py-2.5 ${cardClass}`} />)}
        </div>

        <div className={`px-4 py-3.5 ${cardClass}`}>
          <div className="mb-2.5 typography-micro text-muted-foreground">Last assistant message</div>
          <div className="grid grid-cols-3 gap-x-4 gap-y-2.5">
            <Stat label="Input" value={count(usage?.input ?? 0)} />
            <Stat label="Output" value={count(usage?.output ?? 0)} />
            <Stat label="Cache read" value={count(usage?.cacheRead ?? 0)} />
            <Stat label="Cache write" value={count(usage?.cacheWrite ?? 0)} />
            <Stat label="Cache hit" value={context ? `${context.cacheHitPercent.toFixed(1)}%` : '—'} />
          </div>
        </div>

        <div>
          <div className="flex h-1 overflow-hidden rounded-full bg-[var(--surface-subtle)]">
            {makeup.map((side) => <div key={side.label} style={{ width: `${side.percent}%`, backgroundColor: side.color }} />)}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 typography-micro text-subtle-foreground">
            {makeup.map((side) => (
              <span key={side.label} className="inline-flex items-center gap-1.5">
                <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: side.color }} />
                {side.label} <span className="tabular-nums">{side.percent.toFixed(0)}%</span>
              </span>
            ))}
          </div>
        </div>

        <div>
          <div className="typography-micro text-muted-foreground">Raw messages</div>
          <div className="mt-2.5 space-y-1">
            {[...records].reverse().map((record) => <RawMessage key={record.info.id} record={record} />)}
          </div>
        </div>
      </div>
    </div>
  );
};

/** The Context panel: how full the model's window is, what fills it, and the messages as Pi has them. */
export const ContextPanelContent: React.FC = () => {
  const sessionId = useSessionUIStore((state) => state.currentSessionId);
  return sessionId ? <SessionContext key={sessionId} sessionId={sessionId} /> : (
    <div className="flex h-full items-center justify-center p-6 text-center typography-ui-label text-muted-foreground">
      Open a session to inspect context.
    </div>
  );
};
