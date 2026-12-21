import { expect, test } from 'bun:test';

import { areStaticToolRowPropsEqual } from './StaticToolRow';

const part = { id: 'tool-1', type: 'tool' as const, tool: 'read', state: { status: 'running' } };
const activity = { id: part.id, messageId: 'a1', kind: 'tool' as const, part };
const props = { toolName: 'read', activity, animateTailText: false };

test.each([
    ['an equal copy', { activity: { ...activity } }, true],
    ['new output', { activity: { ...activity, part: { ...part, state: { status: 'running', output: 'b' } } } }, false],
    ['another message', { activity: { ...activity, messageId: 'a2' } }, false],
    ['another tool name', { toolName: 'grep' }, false],
    ['a tail that starts moving', { animateTailText: true }, false],
])('a tool row, given %s, keeps what it drew: %p', (_name, change, kept) => {
    expect(areStaticToolRowPropsEqual(props, { ...props, ...change })).toBe(kept);
});
