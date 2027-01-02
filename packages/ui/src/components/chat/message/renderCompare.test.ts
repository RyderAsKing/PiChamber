import { expect, test } from 'bun:test';
import type { Message, Part } from '@/lib/chat/types';

import { areMessagesEqual, arePartsEqual } from './renderCompare';

const state = { status: 'running' };

// A field missing from the comparison is a row that never repaints.
test.each<[string, Part, Record<string, unknown>]>([
  ['text', { id: 'p1', type: 'text', text: 'hel' }, { id: 'p2', type: 'reasoning', text: 'hello' }],
  ['tool', { id: 'p1', type: 'tool', tool: 'bash', state }, { tool: 'read', state: { status: 'completed' } }],
  ['file', { id: 'p1', type: 'file' }, { filename: 'a.png', mime: 'image/png', url: 'data:,', size: 4 }],
])('a %s part repaints for each thing it shows, and not for an equal copy', (_name, part, changes) => {
  expect(arePartsEqual([part], [{ ...part }])).toBe(true);
  expect(arePartsEqual([part], [part, part])).toBe(false);
  for (const [field, value] of Object.entries(changes)) {
    expect([field, arePartsEqual([part], [{ ...part, [field]: value }])]).toEqual([field, false]);
  }
});

test('a message repaints for each thing it shows, and not for an equal copy', () => {
  const info: Message = { id: 'a1', role: 'assistant', sessionID: 's1', time: { created: 1 } };
  const equal = (change: Partial<Message>, parts: Part[] = []) =>
    areMessagesEqual({ info, parts: [] }, { info: { ...info, ...change }, parts });
  expect(equal({})).toBe(true);
  expect(equal({}, [{ id: 'p1', type: 'text', text: 'more' }])).toBe(false);

  const visible = {
    id: 'a2', role: 'user', sessionID: 's2', finish: 'stop', providerID: 'p', modelID: 'm', variant: 'high',
    customType: 'pichamber.card', data: { title: 'Updated' }, details: { count: 2 }, text: 'Updated',
    render: {}, bashExecution: {}, time: { created: 2 }, error: { name: 'SessionCompaction' },
  };
  for (const [field, value] of [...Object.entries(visible), ['time', { created: 1, completed: 2 }] as const]) {
    expect([field, equal({ [field]: value })]).toEqual([field, false]);
  }
});
