import { describe, expect, test } from 'bun:test';

import { formatRunUsage, isOwnSubagentCall, parseSubagentDetails, runsFromInput, summarizeRuns, summarizeToolCall } from './details';

const usage = { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, cost: 0.01, contextTokens: 900, turns: 2 };

describe('parseSubagentDetails: PiChamber shape', () => {
  test('reads runs as sent', () => {
    const details = parseSubagentDetails({
      mode: 'parallel',
      results: [
        { agent: 'scout', agentSource: 'bundled', task: 'Find auth', status: 'running', usage, activity: [{ kind: 'tool', name: 'bash', text: '$ rg token' }], output: '' },
        { agent: 'planner', task: 'Plan', status: 'done', usage, activity: [], output: '1. Do it' },
      ],
    }, 'running');
    expect(details?.mode).toBe('parallel');
    expect(details?.runs.map((run) => run.status)).toEqual(['running', 'done']);
    expect(details?.runs[0]?.activity[0]).toEqual({ kind: 'tool', name: 'bash', text: '$ rg token' });
    expect(details?.runs[1]?.output).toBe('1. Do it');
  });

  test('a run still marked running after the call ended reads as stopped', () => {
    const details = parseSubagentDetails({ mode: 'single', results: [{ agent: 'a', task: 't', status: 'running' }] }, 'cancelled');
    expect(details?.runs[0]?.status).toBe('aborted');
  });
});

describe('isOwnSubagentCall', () => {
  const run = { agent: 'scout', task: 'Look', status: 'done', usage, activity: [], output: 'ok' };

  test('stamped details are the plugin\'s, on or off; another stamp is not', () => {
    expect(isOwnSubagentCall({ pichamberPlugin: 'subagents', mode: 'single', agentScope: 'user', results: [run] })).toBe(true);
    expect(isOwnSubagentCall({ pichamberPlugin: 'other', mode: 'single', agentScope: 'user', results: [run] })).toBe(false);
  });

  test('older unstamped runs in the plugin\'s exact shape still count', () => {
    expect(isOwnSubagentCall({ mode: 'single', agentScope: 'user', results: [run] })).toBe(true);
  });

  test('another extension\'s subagent details do not, Pi\'s example and pi-subagents included', () => {
    // Pi's example: whole messages and an exit code, no status.
    expect(isOwnSubagentCall({ mode: 'single', agentScope: 'user', results: [{ agent: 'a', task: 't', exitCode: 0, messages: [] }] })).toBe(false);
    // pi-subagents: extra keys, a detached run with exit code -2.
    expect(isOwnSubagentCall({ mode: 'single', runId: 'r1', results: [{ agent: 'worker', task: '[prompt redacted]', exitCode: -2, detached: true }] })).toBe(false);
    // A management call with no runs.
    expect(isOwnSubagentCall({ mode: 'management', agentScope: 'user', results: [] })).toBe(false);
  });

  test('a running call with no details yet is the plugin\'s only while it is on', () => {
    expect(isOwnSubagentCall(undefined, { pluginOn: true })).toBe(true);
    expect(isOwnSubagentCall({}, { pluginOn: true })).toBe(true);
    expect(isOwnSubagentCall(undefined, { pluginOn: false })).toBe(false);
    expect(isOwnSubagentCall(undefined)).toBe(false);
    // Unstamped details while running are another extension's, even with the plugin on.
    expect(isOwnSubagentCall({ mode: 'single', runId: 'r1', results: [] }, { pluginOn: true })).toBe(false);
  });
});

test('other details are not sub-agent calls', () => {
  expect(parseSubagentDetails(undefined, 'completed')).toBeNull();
  expect(parseSubagentDetails({ title: 'x' }, 'completed')).toBeNull();
});

test('runsFromInput queues the requested runs', () => {
  expect(runsFromInput({ agent: 'scout', task: 'Look' })?.runs).toMatchObject([{ agent: 'scout', status: 'queued' }]);
  expect(runsFromInput({ tasks: [{ agent: 'a', task: '1' }, { agent: 'b', task: '2' }] })?.mode).toBe('parallel');
  expect(runsFromInput({ chain: [{ agent: 'a', task: '1' }] })?.runs[0]?.step).toBe(1);
  expect(runsFromInput({})).toBeNull();
});

test('summaries', () => {
  expect(summarizeToolCall('bash', { command: 'ls -la' })).toBe('$ ls -la');
  expect(summarizeToolCall('grep', { pattern: 'x', path: 'src' })).toBe('grep /x/ in src');
  expect(summarizeToolCall('custom', {})).toBe('custom');
  expect(formatRunUsage({ turns: 1, input: 9000, output: 1000, cost: 0, contextTokens: 0 })).toBe('1 turn · 10k tokens');
  const done = { agent: 'a', source: 'x', task: '', status: 'done' as const, usage: { turns: 0, input: 0, output: 0, cost: 0, contextTokens: 0 }, activity: [], output: '' };
  expect(summarizeRuns([done, { ...done, status: 'failed' }, { ...done, status: 'running' }])).toBe('1 of 3 done, 1 failed');
  expect(summarizeRuns([done, { ...done, status: 'aborted' }, { ...done, status: 'failed' }])).toBe('1 of 3 done, 1 failed, 1 stopped');
});

