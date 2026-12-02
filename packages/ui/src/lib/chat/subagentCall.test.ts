import { describe, expect, test } from 'bun:test';

import { describeSubagentCall, subagentLaunchCount } from './subagentCall';

describe('subagentCall', () => {
    test('a management action starts no child and names its target', () => {
        expect(subagentLaunchCount({ action: 'guide', options: { topic: 'tool-reference/execution-examples' } })).toBe(0);
        expect(describeSubagentCall({ action: 'guide', options: { topic: 'tool-reference/execution-examples' } })).toBe('guide · tool-reference/execution-examples');
        expect(describeSubagentCall({ action: 'list' })).toBe('list');
        expect(describeSubagentCall({ action: 'status', id: '18d9c2f8-4f76-48c2' })).toBe('status · 18d9c2f8');
    });

    test('launches count each child and read as agent and task', () => {
        expect(subagentLaunchCount({ agent: 'scout', task: 'Map it' })).toBe(1);
        expect(describeSubagentCall({ agent: 'scout', task: 'Explore this repo\nthen report' })).toBe('scout · Explore this repo');
        expect(subagentLaunchCount({ chain: [{ agent: 'scout' }, { agent: 'reviewer' }] })).toBe(2);
        expect(describeSubagentCall({ chain: [{ agent: 'scout' }, { agent: 'reviewer' }] })).toBe('Chain · scout → reviewer');
        expect(describeSubagentCall({ tasks: [{ agent: 'a' }, { agent: 'b' }] })).toBe('Parallel · a, b');
        expect(subagentLaunchCount({ workflow: true })).toBe(1);
        expect(describeSubagentCall({ workflow: true })).toBe('Workflow');
        expect(subagentLaunchCount({})).toBe(0);
        expect(describeSubagentCall(undefined)).toBe('');
    });

    test('long tasks are clipped', () => {
        const described = describeSubagentCall({ agent: 'scout', task: 'x'.repeat(300) });
        expect(described.length).toBe(100);
        expect(described.endsWith('…')).toBe(true);
    });
});
