import { afterEach, beforeEach, expect, test } from 'bun:test';

import { projectSession } from '@/lib/pi/event-reducer';
import { FakePi, settle } from '@/sync/__tests__/fake-pi';

let pi: FakePi;
beforeEach(() => { pi = new FakePi(); });
afterEach(() => pi.dispose());

test('a tool that finished while events were missed is shown finished, once', async () => {
  pi.sequence = 10;
  const session = pi.add('open', { messages: [{ id: 'u0', role: 'user', text: 'before' }], lastSequence: 10 });
  const store = await pi.attach('/repo', 'open');
  const reply = 'assistant-open-13';
  await pi.emit('session.lifecycle', 'open', { state: 'busy' });
  await pi.emit('assistant.message.start', 'open', { messageId: 'user-open-12', role: 'user', text: 'go', startedAt: 5 });
  await pi.emit('assistant.message.start', 'open', { messageId: reply, role: 'assistant', parentId: 'user-open-12', startedAt: 6 });
  await pi.emit('assistant.message.end', 'open', { messageId: reply, text: '', continuing: true });
  await pi.emit('session.tool.start', 'open', { toolCallId: 't1', partId: 'p', messageId: reply, name: 'bash', state: 'running' });

  // Missed: t1 ended, and t2 started and still runs.
  pi.sequence += 5;
  const step = (id: string, toolCallId: string, state: string) => (
    { id, role: 'assistant' as const, text: '', parts: [{ type: 'tool', toolCallId, name: 'bash', state }] });
  session.messages = [
    { id: 'u0', role: 'user', text: 'before' },
    { id: 'e1', role: 'user', text: 'go' },
    step('e2', 't1', 'completed'),
    step('e3', 't2', 'running'),
  ];
  await pi.reconnect();
  await pi.emitSnapshot('open', { resync: true });
  await settle();

  const { messages } = projectSession(store.getState().reducer.bySession.get('open')!);
  expect(messages.flatMap(({ parts }) => parts.flatMap(({ tool }) => (tool ? [`${tool.toolCallId} ${tool.state}`] : []))))
    .toEqual(['t1 completed', 't2 running']);
});

test('a text reply that ended while events were missed is shown once', async () => {
  pi.sequence = 10;
  const session = pi.add('open', { messages: [{ id: 'u0', role: 'user', text: 'before' }], lastSequence: 10 });
  const store = await pi.attach('/repo', 'open');
  const reply = 'assistant-open-13';
  await pi.emit('session.lifecycle', 'open', { state: 'busy' });
  await pi.emit('assistant.message.start', 'open', { messageId: 'user-open-12', role: 'user', text: 'go', startedAt: 5 });
  await pi.emit('assistant.message.start', 'open', { messageId: reply, role: 'assistant', parentId: 'user-open-12', startedAt: 6 });
  await pi.emit('assistant.message.delta', 'open', { messageId: reply, contentIndex: 0, delta: 'Hello' });

  // Missed: assistant.message.end. The daemon stored the finished reply.
  pi.sequence += 5;
  session.messages = [
    { id: 'u0', role: 'user', text: 'before' },
    { id: 'e1', role: 'user', text: 'go' },
    { id: 'e2', role: 'assistant', text: 'Hello' },
  ];
  await pi.reconnect();
  await pi.emitSnapshot('open', { resync: true });
  await settle();

  const { messages } = projectSession(store.getState().reducer.bySession.get('open')!);
  expect(messages.filter(({ role }) => role === 'assistant').map(({ text }) => text)).toEqual(['Hello']);
});
