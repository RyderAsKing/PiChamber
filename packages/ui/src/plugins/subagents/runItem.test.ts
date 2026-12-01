import { describe, expect, test } from 'bun:test';

import type { SubagentRun } from './details';
import { runItem } from './runItem';

const run: SubagentRun = {
  agent: 'scout',
  source: 'user',
  task: 'Map the billing code',
  status: 'running',
  model: 'anthropic/claude-sonnet-4-5',
  usage: { turns: 2, input: 5000, output: 1000, cost: 0, contextTokens: 0 },
  activity: [{ kind: 'tool', name: 'read', text: 'read billing.ts' }],
  output: '',
};

describe('runItem', () => {
  test('a working run shows the working state, its model and the tool it is on', () => {
    expect(runItem({ ...run, step: 2 }, 'a')).toEqual({
      id: 'a',
      title: 'scout',
      description: 'Map the billing code',
      number: 2,
      icon: { provider: 'anthropic' },
      status: { label: 'Working', tone: 'info', state: 'working' },
      step: 'read billing.ts',
    });
  });

  test('a finished run shows its usage, or the meta it is given', () => {
    expect(runItem({ ...run, status: 'done' }, 'a').meta).toBe('2 turns · 6.0k tokens');
    expect(runItem({ ...run, status: 'done' }, 'a', '3:30 PM').meta).toBe('3:30 PM');
    expect(runItem({ ...run, status: 'done' }, 'a').step).toBeUndefined();
  });

  test('no tile for an unknown model, and a stand-in for a missing task', () => {
    const item = runItem({ ...run, model: undefined, task: '', status: 'aborted' }, 'a');
    expect(item.icon).toBeUndefined();
    expect(item.description).toBe('No task given');
    expect(item.status).toEqual({ label: 'Stopped', tone: 'neutral', state: 'stopped' });
  });
});
