import type { ExtensionItem } from '@/lib/pi/extension-blocks';
import { formatRunUsage, type SubagentRun, type SubagentStatus } from './details';
import { splitRunModel } from './model';

/*
 * A sub-agent run as an extension item, so the plugin draws its runs with
 * the same card, row, tile, status and detail header as an extension's.
 */

const RUN_STATUS: Record<SubagentStatus, NonNullable<ExtensionItem['status']>> = {
  queued: { label: 'Waiting', tone: 'neutral', state: 'waiting' },
  running: { label: 'Working', tone: 'info', state: 'working' },
  done: { label: 'Done', tone: 'success', state: 'done' },
  failed: { label: 'Failed', tone: 'error', state: 'failed' },
  aborted: { label: 'Stopped', tone: 'neutral', state: 'stopped' },
};

const providerOf = (model?: string) => splitRunModel(model)?.providerId ?? '';

/** The run as an item: the tool it is on while working, its usage once done. */
export const runItem = (run: SubagentRun, id: string, meta?: string): ExtensionItem => {
  const provider = providerOf(run.model);
  const last = run.activity[run.activity.length - 1];
  return {
    id,
    title: run.agent,
    description: run.task || 'No task given',
    ...(run.step !== undefined ? { number: run.step } : {}),
    ...(provider ? { icon: { provider } } : {}),
    status: RUN_STATUS[run.status],
    ...(run.status === 'running' && last?.kind === 'tool' ? { step: last.text } : {}),
    ...(meta ? { meta } : run.status === 'done' && formatRunUsage(run.usage) ? { meta: formatRunUsage(run.usage) } : {}),
  };
};
