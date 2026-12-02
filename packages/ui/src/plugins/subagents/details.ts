/**
 * Reads the Sub-agents plugin's `subagent` details into one display model:
 * each result carries `status`, a short `activity` list, and the final
 * `output` (kept small so live updates stay cheap). Only calls the plugin
 * made are read (`ownership.ts`); another extension's `subagent` tool draws
 * its own view, if any.
 */

import { hasOnlyKeys, pluginMadeCall } from '../ownership';

export type SubagentStatus = 'queued' | 'running' | 'done' | 'failed' | 'aborted';

export interface SubagentActivity {
  kind: 'tool' | 'text';
  /** Tool name for `tool` items. */
  name?: string;
  text: string;
}

export interface SubagentUsage {
  turns: number;
  input: number;
  output: number;
  cost: number;
  contextTokens: number;
}

export interface SubagentRun {
  agent: string;
  source: string;
  task: string;
  step?: number;
  status: SubagentStatus;
  model?: string;
  usage: SubagentUsage;
  activity: SubagentActivity[];
  output: string;
  error?: string;
}

export interface SubagentDetails {
  mode: 'single' | 'parallel' | 'chain';
  runs: SubagentRun[];
}

export const MODE_LABEL: Record<SubagentDetails['mode'], string> = {
  single: 'Sub-agent',
  parallel: 'Sub-agents in parallel',
  chain: 'Sub-agent chain',
};

/** Status of the `subagent` tool call itself, from the tool part. */
type SubagentCallStatus = 'running' | 'completed' | 'error' | 'cancelled' | string | undefined;

const MAX_ACTIVITY = 40;
const MAX_TEXT = 400;

const isRecord = (value: unknown): value is Record<string, unknown> => (
  typeof value === 'object' && value !== null && !Array.isArray(value)
);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const clip = (text: string, max = MAX_TEXT): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const STATUSES: ReadonlySet<string> = new Set(['queued', 'running', 'done', 'failed', 'aborted']);

/** The plugin's details before it stamped them: these keys, and every run with its `status`. */
export const isLegacySubagentDetails = (metadata: unknown): boolean => (
  hasOnlyKeys(metadata, ['mode', 'agentScope', 'results'])
  && typeof metadata.agentScope === 'string'
  && Array.isArray(metadata.results)
  && metadata.results.length > 0
  && metadata.results.every((result) => isRecord(result) && STATUSES.has(str(result.status)))
);

/**
 * Whether the Sub-agents plugin made this call. `pluginOn` matters only while
 * the call runs and has no details yet.
 */
export const isOwnSubagentCall = (metadata: unknown, working?: { pluginOn: boolean }): boolean => (
  pluginMadeCall({ pluginId: 'subagents', metadata, isLegacyResult: isLegacySubagentDetails, working })
);

const readUsage = (value: unknown): SubagentUsage => {
  const usage = isRecord(value) ? value : {};
  return {
    turns: num(usage.turns),
    input: num(usage.input),
    output: num(usage.output),
    cost: num(usage.cost),
    contextTokens: num(usage.contextTokens),
  };
};

/** A one-line summary of a child's tool call, like Pi's own renderer. */
export const summarizeToolCall = (name: string, args: unknown): string => {
  const record = isRecord(args) ? args : {};
  const path = str(record.file_path) || str(record.path);
  switch (name) {
    case 'bash':
      return `$ ${clip(str(record.command) || '…', 120)}`;
    case 'read':
    case 'write':
    case 'edit':
    case 'ls':
      return path ? `${name} ${path}` : name;
    case 'grep':
      return `grep /${clip(str(record.pattern), 60)}/${path ? ` in ${path}` : ''}`;
    case 'find':
      return `find ${clip(str(record.pattern) || '*', 60)}${path ? ` in ${path}` : ''}`;
    default: {
      let preview = '';
      try {
        preview = JSON.stringify(args) ?? '';
      } catch {
        preview = '';
      }
      return preview && preview !== '{}' ? `${name} ${clip(preview, 80)}` : name;
    }
  }
};

const readActivity = (value: unknown): SubagentActivity[] => {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): SubagentActivity[] => {
    if (!isRecord(item)) return [];
    const text = str(item.text);
    if (item.kind === 'tool') return [{ kind: 'tool', name: str(item.name) || 'tool', text: text || str(item.name) }];
    if (item.kind === 'text' && text) return [{ kind: 'text', text }];
    return [];
  }).slice(-MAX_ACTIVITY);
};

const readRun = (value: unknown, callStatus: SubagentCallStatus): SubagentRun | null => {
  if (!isRecord(value) || !STATUSES.has(str(value.status))) return null;
  let status = str(value.status) as SubagentStatus;
  // A run the call left behind (the call ended without updating it).
  if ((status === 'running' || status === 'queued') && callStatus !== 'running') status = 'aborted';
  return {
    agent: str(value.agent) || 'agent',
    source: str(value.agentSource) || str(value.source) || 'unknown',
    task: str(value.task),
    ...(typeof value.step === 'number' ? { step: value.step } : {}),
    ...(str(value.model) ? { model: str(value.model) } : {}),
    usage: readUsage(value.usage),
    status,
    activity: readActivity(value.activity),
    output: str(value.output),
    ...(str(value.error) ? { error: str(value.error) } : {}),
  };
};

/** The plugin's details as a display model, or `null` when they are not a sub-agent call's. */
export const parseSubagentDetails = (metadata: unknown, callStatus: SubagentCallStatus): SubagentDetails | null => {
  if (!isRecord(metadata) || !Array.isArray(metadata.results)) return null;
  const mode = metadata.mode === 'parallel' || metadata.mode === 'chain' ? metadata.mode : 'single';
  const runs = metadata.results.flatMap((result) => {
    const run = readRun(result, callStatus);
    return run ? [run] : [];
  });
  return { mode, runs };
};

/** Runs from the call's input, before the first update arrives. */
export const runsFromInput = (input: unknown): SubagentDetails | null => {
  if (!isRecord(input)) return null;
  const queued = (agent: unknown, task: unknown, step?: number): SubagentRun => ({
    agent: str(agent) || 'agent',
    source: 'unknown',
    task: str(task),
    ...(step !== undefined ? { step } : {}),
    status: 'queued',
    usage: readUsage(null),
    activity: [],
    output: '',
  });
  if (Array.isArray(input.chain) && input.chain.length > 0) {
    return { mode: 'chain', runs: input.chain.filter(isRecord).map((item, index) => queued(item.agent, item.task, index + 1)) };
  }
  if (Array.isArray(input.tasks) && input.tasks.length > 0) {
    return { mode: 'parallel', runs: input.tasks.filter(isRecord).map((item) => queued(item.agent, item.task)) };
  }
  if (input.agent && input.task) return { mode: 'single', runs: [queued(input.agent, input.task)] };
  return null;
};

const formatTokenCount = (count: number): string => {
  if (count < 1000) return String(count);
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
};

/** "3 turns · 12k tokens" for a run that has usage. */
export const formatRunUsage = (usage: SubagentUsage): string => {
  const parts: string[] = [];
  if (usage.turns > 0) parts.push(usage.turns === 1 ? '1 turn' : `${usage.turns} turns`);
  const tokens = usage.input + usage.output;
  if (tokens > 0) parts.push(`${formatTokenCount(tokens)} tokens`);
  return parts.join(' · ');
};

/** "2 of 3 done" style progress for a call. */
export const summarizeRuns = (runs: SubagentRun[]): string => {
  const finished = runs.filter((run) => run.status === 'done').length;
  const failed = runs.filter((run) => run.status === 'failed').length;
  const stopped = runs.filter((run) => run.status === 'aborted').length;
  const parts = [`${finished} of ${runs.length} done`];
  if (failed > 0) parts.push(`${failed} failed`);
  if (stopped > 0) parts.push(`${stopped} stopped`);
  return parts.join(', ');
};
