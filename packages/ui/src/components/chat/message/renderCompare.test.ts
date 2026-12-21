import { describe, expect, test } from 'bun:test';
import type { Message, Part } from '@/lib/chat/types';

import type { TurnGroupingContext } from '../lib/turns/types';
import {
  areOptionalNeighborMessagesEqual,
  areRenderRelevantMessagesEqual,
  areRenderRelevantPartsEqual,
  areTurnGroupingContextsEqual,
} from './renderCompare';

const state = { status: 'running' };

// A field missing from the comparison is a row that never repaints.
test.each<[string, Part, Record<string, unknown>]>([
  ['text', { id: 'p1', type: 'text', text: 'hel' }, { id: 'p2', type: 'reasoning', text: 'hello' }],
  ['tool', { id: 'p1', type: 'tool', tool: 'bash', state }, { tool: 'read', state: { status: 'completed' } }],
  ['file', { id: 'p1', type: 'file' }, { filename: 'a.png', mime: 'image/png', url: 'data:,', size: 4 }],
])('a %s part repaints for each thing it shows, and not for an equal copy', (_name, part, changes) => {
  expect(areRenderRelevantPartsEqual([part], [{ ...part }])).toBe(true);
  expect(areRenderRelevantPartsEqual([part], [part, part])).toBe(false);
  for (const [field, value] of Object.entries(changes)) {
    expect([field, areRenderRelevantPartsEqual([part], [{ ...part, [field]: value }])]).toEqual([field, false]);
  }
});

test('a message repaints for what it shows; its neighbours ignore its text and errors', () => {
  const info: Message = { id: 'a1', role: 'assistant', sessionID: 's1', time: { created: 1 } };
  const compare = (change: Partial<Message>, parts: Part[] = []) => {
    const [left, right] = [{ info, parts: [] }, { info: { ...info, ...change }, parts }];
    return [areRenderRelevantMessagesEqual(left, right), areOptionalNeighborMessagesEqual(left, right)];
  };
  expect(compare({})).toEqual([true, true]);
  expect(compare({}, [{ id: 'p1', type: 'text', text: 'more' }])).toEqual([false, true]);
  expect(compare({ error: { name: 'SessionCompaction' } })).toEqual([false, true]);

  const visible = {
    id: 'a2', role: 'user', sessionID: 's2', finish: 'stop', providerID: 'p', modelID: 'm', variant: 'high',
    render: {}, bashExecution: {}, time: { created: 2 },
  };
  for (const [field, value] of [...Object.entries(visible), ['time', { created: 1, completed: 2 }] as const]) {
    expect([field, ...compare({ [field]: value })]).toEqual([field, false, false]);
  }
  const message = { info, parts: [] };
  expect(areOptionalNeighborMessagesEqual(undefined, undefined)).toBe(true);
  expect(areOptionalNeighborMessagesEqual(message, undefined)).toBe(false);
});

describe('what a turn tells its messages', () => {
  const activity = { id: 't1', messageId: 'a1', kind: 'tool' as const, part: { id: 't1', type: 'tool', state } };
  const context: TurnGroupingContext = {
    isLastAssistantInTurn: true, isWorking: false, activityParts: [activity], revealedPartIds: new Set(['p1']),
  };

  test.each<[string, Partial<TurnGroupingContext>, boolean]>([
    ['equal copies', { activityParts: [{ ...activity }], revealedPartIds: new Set(['p1']) }, true],
    ['a turn that starts working', { isWorking: true }, false],
    ['a later reply in the turn', { isLastAssistantInTurn: false }, false],
    ['another thinking level on the prompt', { userMessageVariant: 'high' }, false],
    ['a tool that changed', { activityParts: [{ ...activity, part: { ...activity.part, state: {} } }] }, false],
    ['activity that ended', { activityParts: [{ ...activity, endedAt: 1 }] }, false],
    ['more activity', { activityParts: [activity, activity] }, false],
    ['other revealed replies', { revealedPartIds: new Set(['p2']) }, false],
    ['no revealed replies', { revealedPartIds: undefined }, false],
  ])('%s', (_name, change, equal) => {
    expect(areTurnGroupingContextsEqual(context, { ...context, ...change })).toBe(equal);
  });

  test('a message without a turn', () => {
    expect(areTurnGroupingContextsEqual(undefined, undefined)).toBe(true);
    expect(areTurnGroupingContextsEqual(context, undefined)).toBe(false);
  });
});
