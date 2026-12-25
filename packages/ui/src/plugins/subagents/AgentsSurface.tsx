import React from 'react';

import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { ItemCard, ItemRow } from '@/components/extensions/ExtensionItems';
import { PanelBackBar } from '@/components/extensions/PanelBackBar';
import { Button } from '@/components/ui/button';
import type { PiReducerMessagePart } from '@/lib/pi/reducers/reducerTypes';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { isOwnSubagentCall, parseSubagentDetails, type SubagentDetails, type SubagentRun } from './details';
import { SubagentRunDetail } from './RunDetail';
import { useSubagentSelection } from './selection';
import { runItem } from './runItem';
import { SUBAGENT_TOOL } from './sessionCalls';

const sameParts = (a: PiReducerMessagePart[], b: PiReducerMessagePart[]) => (
  a.length === b.length && a.every((part, index) => part === b[index])
);

const TIME_FORMAT = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const DATE_TIME_FORMAT = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** Time of day for calls from today, date and time otherwise. */
const formatCallTime = (startedAt: number): string => {
  const date = new Date(startedAt);
  return date.toDateString() === new Date().toDateString() ? TIME_FORMAT.format(date) : DATE_TIME_FORMAT.format(date);
};

interface AgentCall {
  id: string;
  startedAt: number;
  details: SubagentDetails;
}

/** One run of one call, as the list shows it. */
interface ListedRun {
  key: string;
  callId: string;
  index: number;
  startedAt: number;
  run: SubagentRun;
}

function ListHeading({ title, count }: { title: string; count: number }) {
  return (
    <header className="flex items-baseline gap-2 px-0.5">
      <h3 className="typography-meta font-medium text-foreground">{title}</h3>
      <span className="typography-micro tabular-nums text-subtle-foreground">{count}</span>
    </header>
  );
}

/**
 * The Agents panel: the session's sub-agents that are working or waiting now
 * as live cards on top, and every finished one below as a row, newest call
 * first. Either opens that run on its own (task, steps, answer). Desktop
 * rail surface of the Sub-agents plugin; phones open a run from the chat in
 * a sheet instead.
 */
export function AgentsSurface({ sessionId }: { sessionId: string | null | undefined }) {
  // The reducer keeps parts copy-on-write, so identity tells whether a call
  // changed. Selecting only `subagent` parts keeps other activity cheap.
  const parts = usePiSessionSnapshot(
    (state) => {
      const session = sessionId ? state.reducer.bySession.get(sessionId) : undefined;
      return [...(session?.parts.values() ?? [])].filter((part) => part.type === 'tool' && part.tool?.name === SUBAGENT_TOOL);
    },
    sameParts,
    sessionId ? `session:${sessionId}` : 'chrome',
  );

  const calls = React.useMemo<AgentCall[]>(() => parts.flatMap((part) => {
    // Only the plugin's own calls; one with no details yet shows with its first update.
    if (!isOwnSubagentCall(part.tool?.metadata)) return [];
    const details = parseSubagentDetails(part.tool?.metadata, part.tool?.state === 'pending' ? 'running' : part.tool?.state);
    if (!details || details.runs.length === 0) return [];
    return [{ id: part.id, startedAt: part.tool?.startedAt ?? 0, details }];
  }).sort((a, b) => b.startedAt - a.startedAt), [parts]);

  // Calls are newest first; a call's own runs keep their order.
  const { active, finished } = React.useMemo(() => {
    const active: ListedRun[] = [];
    const finished: ListedRun[] = [];
    for (const call of calls) {
      call.details.runs.forEach((run, index) => {
        const item = { key: `${call.id}:${index}`, callId: call.id, index, startedAt: call.startedAt, run };
        (run.status === 'running' || run.status === 'queued' ? active : finished).push(item);
      });
    }
    return { active, finished };
  }, [calls]);

  const selected = useSubagentSelection((state) => state.selected);
  const select = useSubagentSelection((state) => state.select);
  const runs = calls.find((call) => call.id === selected?.callId)?.details.runs;
  const selectedRun = selected ? runs?.[selected.index] : undefined;

  if (selected && runs && selectedRun) {
    const { callId, index } = selected;
    const step = (label: string, icon: IconName, target: number) => (
      <Button
        variant="ghost"
        size="icon"
        className="size-7"
        aria-label={label}
        disabled={!runs[target]}
        onClick={() => select({ callId, index: target })}
      >
        <Icon name={icon} className="size-4" />
      </Button>
    );
    return (
      <div className="@container flex h-full min-h-0 flex-col" data-testid="agents-surface">
        <PanelBackBar label="All agents" onBack={() => select(null)}>
          {runs.length > 1 ? (
            <>
              <span className="mr-1 typography-micro tabular-nums text-subtle-foreground">{`${index + 1} of ${runs.length}`}</span>
              {step('Previous sub-agent', 'arrow-up-s', index - 1)}
              {step('Next sub-agent', 'arrow-down-s', index + 1)}
            </>
          ) : null}
        </PanelBackBar>
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          <SubagentRunDetail run={selectedRun} />
        </div>
      </div>
    );
  }

  if (calls.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1.5 p-6 text-center">
        <p className="typography-ui-label font-medium text-foreground">{'No sub-agents in this session'}</p>
        <p className="max-w-64 text-balance typography-micro text-muted-foreground">
          {'When the agent hands work to sub-agents, each one shows up here with its steps and answer.'}
        </p>
      </div>
    );
  }

  return (
    <div className="@container flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3" data-testid="agents-surface">
      {active.length > 0 ? (
        <section className="flex flex-col gap-2" aria-label="Working">
          <ListHeading title="Working" count={active.length} />
          <div className="grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-2">
            {active.map((item) => (
              <ItemCard
                key={item.key}
                item={runItem(item.run, item.key)}
                onOpen={() => select({ callId: item.callId, index: item.index })}
              />
            ))}
          </div>
        </section>
      ) : null}
      {finished.length > 0 ? (
        <section className="flex flex-col gap-2" aria-label="Finished">
          <ListHeading title="Finished" count={finished.length} />
          <ul className="-mx-2 flex flex-col">
            {finished.map((item) => (
              <li key={item.key}>
                <ItemRow
                  item={runItem(item.run, item.key, item.startedAt > 0 ? formatCallTime(item.startedAt) : undefined)}
                  onOpen={() => select({ callId: item.callId, index: item.index })}
                />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
