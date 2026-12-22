import { afterEach, beforeEach, expect, test } from 'bun:test';

import type { PiSessionStore } from '@/apps/pi-session-store';
import { isLastTurnWorking } from '@/components/chat/lib/turns/assistantWorkingState';

import { FakePi, settle } from './__tests__/fake-pi';
import { selectAwaitingPromptEcho } from './suspend-live-tail-records';

// Between sending a prompt and seeing it in the transcript, the last turn
// shown is the previous one, which must not look as if it were working again.

let pi: FakePi;
let store: PiSessionStore;
beforeEach(async () => {
  pi = new FakePi();
  pi.add('s1', { messages: [{ id: 'u1', role: 'user', text: 'first' }, { id: 'a1', role: 'assistant', text: 'done' }] });
  store = await pi.attach('/repo', 's1');
});
afterEach(() => pi.dispose());

const session = () => store.getState().reducer.bySession.get('s1')!;
const awaiting = () => selectAwaitingPromptEcho(session());
const lastTurnLooksWorking = () => isLastTurnWorking(
  { assistantMessages: [], isStreaming: false, isSteering: false },
  {
    isWorking: session().lifecycle === 'busy',
    isAwaitingRecovery: false,
    awaitingPromptEcho: awaiting(),
    streamingMessageId: null,
  },
);

test('the previous turn does not look busy until the sent prompt shows up', async () => {
  const sending = pi.hold('sendPrompt');
  const sent = store.prompt('s1', 'second', 'prompt');
  await settle();
  expect([session().lifecycle, awaiting(), lastTurnLooksWorking()]).toEqual(['busy', true, false]);
  await sending.release();
  await sent;
  expect([session().lifecycle, awaiting(), lastTurnLooksWorking()]).toEqual(['busy', true, false]);
  await pi.emit('assistant.message.start', 's1', { messageId: 'u2', role: 'user', text: 'second', startedAt: 3 });
  expect([awaiting(), lastTurnLooksWorking()]).toEqual([false, true]);
  // Dropped, so that streamed text does not search the transcript each time.
  expect(session().awaitingPromptEcho).toBeUndefined();
});

for (const delivery of ['steer', 'followUp'] as const) {
  test(`a ${delivery} adds to the running turn, so it ends the wait`, async () => {
    await store.prompt('s1', 'second', 'prompt');
    await store.prompt('s1', 'adjust', delivery);
    expect(session().awaitingPromptEcho).toBeUndefined();
  });
}

for (const [situation, lifecycle, end] of [
  ['the send fails', 'error', async () => {
    pi.fail('sendPrompt', new Error('daemon unavailable'));
    await expect(store.prompt('s1', 'second', 'prompt')).rejects.toThrow('daemon unavailable');
  }],
  ['the turn is interrupted first', 'interrupted', async () => {
    await store.prompt('s1', 'second', 'prompt');
    await pi.emit('session.interrupted', 's1', {});
  }],
] as const) {
  test(`nothing is awaited once ${situation}`, async () => {
    await end();
    expect(session()).toMatchObject({ lifecycle });
    expect(session().awaitingPromptEcho).toBeUndefined();
  });
}
