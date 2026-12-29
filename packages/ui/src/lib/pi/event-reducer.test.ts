import { afterEach, describe, expect, test } from 'bun:test';

import { applyStatusOverlay } from '@/components/chat/lib/turns/applyStatusOverlay';
import { projectTurnRecords } from '@/components/chat/lib/turns/projectTurnRecords';
import { piProjectedToRecords } from '@/lib/chat/pi-to-renderable';
import { selectStreamingAssistantMessageId } from '@/sync/suspend-live-tail-records';

import { readSession, SessionFeed, stored } from './__tests__/session-feed';
import { projectSession } from './event-reducer';

const realNow = Date.now;
afterEach(() => { Date.now = realNow; });

/** `[id, text]` of every message the chat shows. */
const chat = (feed: SessionFeed) => feed.shown.map((message) => [message.id, message.text]);
const records = (feed: SessionFeed) => piProjectedToRecords(projectSession(feed.session));

describe('order', () => {
  test('an event at or before the newest one is dropped, live or already in a read session', () => {
    const live = new SessionFeed();
    expect(live.send('session.lifecycle', { state: 'busy' }, { sequence: 4 })).toBe(true);
    expect(live.send('session.lifecycle', { state: 'idle' }, { sequence: 4 })).toBe(false);
    expect(live.session.lifecycle).toBe('busy');
    const read = new SessionFeed({ lastSequence: 5 });
    expect(read.send('session.lifecycle', { state: 'busy' }, { sequence: 5 })).toBe(false);
    expect(read.send('session.lifecycle', { state: 'busy' }, { sequence: 6 })).toBe(true);
  });

  test('an event for one session leaves the others, and events about none of them, untouched', () => {
    const feed = new SessionFeed();
    feed.send('session.lifecycle', { state: 'idle' }, { sessionId: 'background' });
    feed.start('a1');
    const { state } = feed;
    feed.text('a1', 'token');
    expect(feed.state.bySession.get('background')).toBe(state.bySession.get('background')!);
    // A new title belongs to the session list, not to the transcript.
    const reply = feed.message('a1');
    expect(feed.send('session.updated', { title: 'Fix the parser' })).toBe(true);
    expect(feed.message('a1')).toBe(reply!);
    // An Open request moves the position in the stream but is no session's state.
    const request = { id: 'o1', url: 'http://localhost:3000/', attributed: true, createdAt: 1, serverNow: 1 };
    const { bySession } = feed.state;
    expect(feed.send('session.openUrl', request)).toBe(true);
    expect(feed.send('session.openUrl', request, { sessionId: 'unknown' })).toBe(true);
    expect(feed.state.bySession).toBe(bySession);
    expect(feed.state.lastSequence.get('unknown')).toBe(1);
  });
});

describe('a turn', () => {
  test('a prompt shows with its files at once, and the session is running', () => {
    const feed = new SessionFeed();
    const file = { type: 'file' as const, id: 'u1:file:0', index: 0, mime: 'image/png', filename: 'image.png' };
    feed.start('u1', 'user', { text: 'look', files: [file] });
    expect(feed.message('u1')).toMatchObject({ role: 'user', text: 'look', streaming: false });
    expect(feed.session.lifecycle).toBe('busy');
    expect(records(feed)[0].parts.find((part) => part.type === 'file')).toMatchObject({
      id: 'u1:file:0', mime: 'image/png', filename: 'image.png',
    });
  });

  test('text and thinking grow by every piece sent, and the end is final', () => {
    const feed = new SessionFeed();
    const think = (delta: string) => feed.send('assistant.thinking.delta', { messageId: 'a1', contentIndex: 1, delta });
    feed.start('a1');
    think('10');
    think('00');
    // A piece that repeats the end of the text is not a duplicate.
    expect(feed.part('a1:thinking')).toMatchObject({ text: '1000', streaming: true });
    feed.text('a1', 'Hel');
    // Thinking is over as soon as the answer starts.
    expect(feed.part('a1:thinking')?.streaming).toBe(false);
    feed.text('a1', 'lo');
    expect(feed.shown[0]).toMatchObject({ id: 'a1', parentId: 'u1' });
    expect(feed.part('a1:text')).toMatchObject({ text: 'Hello', streaming: true });

    const usage = {
      input: 100, output: 50, cacheRead: 10, cacheWrite: 5, totalTokens: 165,
      cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
    };
    feed.send('assistant.message.end', { messageId: 'a1', text: 'Hello.', thinking: 'final', durationMs: 100, usage });
    expect(feed.shown[0]).toMatchObject({ text: 'Hello.', thinking: 'final', durationMs: 100, usage, streaming: false });
    expect(feed.part('a1:text')?.text).toBe('Hello.');
    expect(feed.part('a1:thinking')?.text).toBe('final');
    expect(feed.session.streamingMessages.size).toBe(0);
  });

  test('a reply that alternates thinking and text keeps its order when it ends', () => {
    const feed = new SessionFeed();
    feed.start('a1');
    for (const [name, contentIndex, delta] of [
      ['thinking', 0, 'plan'], ['message', 1, 'First. '], ['thinking', 2, 'check'], ['message', 3, 'Second.'],
    ] as const) feed.send(`assistant.${name}.delta`, { messageId: 'a1', partId: `p${contentIndex}`, contentIndex, delta });
    feed.send('assistant.message.end', { messageId: 'a1', text: 'First. Second.', thinking: 'plancheck' });
    expect(feed.session.partOrder.get('a1')!.map((id) => [feed.part(id)!.text, feed.part(id)!.streaming]))
      .toEqual([['plan', false], ['First. ', false], ['check', false], ['Second.', false]]);
  });

  test('a tool keeps what earlier updates said, even when it runs after its message ended', () => {
    const feed = new SessionFeed();
    feed.start('a1');
    feed.send('assistant.thinking.delta', { messageId: 'a1', contentIndex: 0, delta: 'need a command' });
    feed.send('assistant.message.end', { messageId: 'a1', text: '', continuing: true });
    expect(feed.session.streamingMessages.has('a1')).toBe(true);
    // Tool times come from the server's clock and are shown on this device's.
    Date.now = () => 50_000;
    feed.tool('start', { input: { cmd: 'ls' }, render: { call: ['Listing'] }, startedAt: 10_000, serverNow: 20_000 });
    expect(feed.part('a1:thinking')?.streaming).toBe(false);
    expect(feed.session.partOrder.get('a1')).toContain('tool');
    feed.tool('update', { output: 'one', metadata: { truncated: true }, render: { result: ['one'] } });
    feed.tool('update', { output: 'one two' });
    expect(feed.part('tool')).toMatchObject({ tool: { state: 'running', output: 'one two' } });
    feed.tool('end', {
      state: 'error', isError: true, error: 'failed', endedAt: 42_000, render: { result: ['failed'], resultExpanded: ['failed', 'why'] },
    });
    expect(feed.part('tool')).toMatchObject({
      streaming: false,
      tool: {
        state: 'error', isError: true, error: 'failed', input: { cmd: 'ls' }, output: 'one two', metadata: { truncated: true },
        startedAt: 40_000, endedAt: 42_000,
        render: { call: ['Listing'], result: ['failed'], resultExpanded: ['failed', 'why'] },
      },
    });
  });

  test('thinking is also over when a tool starts', () => {
    const feed = new SessionFeed();
    feed.start('a1');
    feed.send('assistant.thinking.delta', { messageId: 'a1', contentIndex: 0, delta: 'need a command' });
    feed.tool('start');
    expect(feed.part('a1:thinking')?.streaming).toBe(false);
  });

  for (const [situation, name, payload, lifecycle, errors] of [
    ['goes idle', 'session.lifecycle', { state: 'idle' }, 'idle', [undefined, undefined]],
    // One failure is one error row, however many replies the turn has.
    ['fails', 'session.error', { code: 'PROVIDER_AUTH_REQUIRED', message: 'missing api key' }, 'error', [undefined, 'PROVIDER_AUTH_REQUIRED']],
    ['is interrupted', 'session.interrupted', { reason: 'daemon-crash', streaming: true }, 'interrupted', ['SESSION_INTERRUPTED', 'SESSION_INTERRUPTED']],
  ] as const) {
    test(`no reply is left streaming when the session ${situation}`, () => {
      const feed = new SessionFeed();
      feed.start('a0');
      feed.send('assistant.message.end', { messageId: 'a0', text: 'Calling tools', continuing: true });
      feed.start('a1');
      feed.text('a1', 'halfway');
      feed.tool('start', { startedAt: 1_000 });
      feed.send(name, payload as never);
      expect(feed.session.lifecycle).toBe(lifecycle);
      expect(feed.session.streamingMessages.size).toBe(0);
      expect(feed.shown.map((message) => [message.id, message.streaming, message.error?.code])).toEqual([
        ['a0', false, errors[0]], ['a1', false, errors[1]],
      ]);
      if (name === 'session.error') {
        expect(feed.part('tool')?.tool?.state).toBe('error');
        expect(feed.message('a1')?.durationMs).toBeGreaterThan(0);
      }
    });
  }

  test('a retry keeps the turn working through the failed reply until the next one has text', () => {
    const feed = new SessionFeed();
    const retry = { attempt: 1, next: 5_000, message: 'Rate limit exceeded' };
    const working = () => selectStreamingAssistantMessageId(feed.session);
    feed.start('u1', 'user');
    feed.start('failed');
    feed.text('failed', 'partial');
    feed.send('assistant.message.end', {
      messageId: 'failed', text: 'partial', error: { code: 'ASSISTANT_ERROR', message: retry.message },
    });
    // Pi has not said yet whether it retries.
    expect(working()).toBe('failed');
    feed.send('session.lifecycle', { state: 'retry', ...retry });
    expect(feed.session.retry).toEqual(retry);
    expect(working()).toBe('failed');
    const overlaid = applyStatusOverlay(records(feed), 'SessionRetry', { message: retry.message });
    expect(overlaid.find((record) => record.info.id === 'failed')?.info.error).toMatchObject({ name: 'SessionRetry' });

    feed.send('session.lifecycle', { state: 'busy' });
    feed.start('recovered');
    expect(feed.session).toMatchObject({ lifecycle: 'retry', retry });
    expect(working()).toBe('recovered');
    feed.text('recovered', 'Recovered');
    expect(feed.session.lifecycle).toBe('busy');
    expect(feed.session.retry).toBeUndefined();
    expect(projectTurnRecords(records(feed)).turns[0]?.assistantMessages.map(({ info }) => info.id)).toEqual(['failed', 'recovered']);
  });

  test('an extension command keeps the session running without a reply to wait for', () => {
    const feed = new SessionFeed();
    const running = () => [feed.session.lifecycle, feed.session.runningCommand, feed.session.streamingMessages.size];
    feed.send('session.lifecycle', { state: 'busy', command: '/pick' });
    expect(running()).toEqual(['busy', '/pick', 0]);
    // The command started a model turn, which can be steered.
    feed.start('a1');
    expect(running()).toEqual(['busy', undefined, 1]);
    feed.snapshot({ lifecycle: 'busy', command: '/pick' });
    expect(running()).toEqual(['busy', '/pick', 0]);
    expect(feed.message('a1')?.streaming).toBe(false);
    for (const settle of [() => feed.send('session.lifecycle', { state: 'idle' }), () => feed.snapshot()]) {
      feed.send('session.lifecycle', { state: 'busy', command: '/pick' });
      settle();
      expect(running()).toEqual(['idle', undefined, 0]);
    }
  });
});

test('queue, model, thinking and compaction show their latest value', () => {
  const feed = new SessionFeed();
  feed.send('session.queue', { steering: 2, followUp: 3 });
  feed.send('session.thinking', { thinking: 'high' });
  feed.send('session.compaction', { phase: 'running', reason: 'threshold', startedAt: 1_000 } as never);
  expect(feed.session.compaction).toEqual({ phase: 'running', reason: 'threshold', startedAt: 1_000 } as never);
  const compaction = {
    phase: 'completed', reason: 'threshold', startedAt: 1_000, completedAt: 2_000,
    tokensBefore: 120_000, estimatedTokensAfter: 24_000, willRetry: false,
  };
  feed.send('session.compaction', compaction as never);
  expect(feed.session).toMatchObject({ queue: { steering: 2, followUp: 3 }, thinking: 'high', compaction });

  // The composer adopts a model an extension chose, so when it did is kept.
  const chosen = () => [feed.session.model?.modelId, feed.session.extensionModelSequence];
  feed.send('session.model', { model: { providerId: 'p', modelId: 'one' } });
  expect(chosen()).toEqual(['one', undefined]);
  feed.send('session.model', { model: { providerId: 'p', modelId: 'two' }, source: 'extension' }, { sequence: 20 });
  feed.send('session.model', { model: { providerId: 'p', modelId: 'three' } });
  expect(chosen()).toEqual(['three', 20]);
  feed.snapshot({ extensionModelSequence: 30 });
  expect(feed.session.extensionModelSequence).toBe(30);
});

describe('a session read from the server', () => {
  test('shows its messages, tools and files as they were stored', () => {
    const usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { total: 1 } };
    const render = { call: ['call'], result: ['result'], resultExpanded: ['result', 'more'] };
    const feed = new SessionFeed({
      messages: [
        stored('u1', 'user', {}, [
          { type: 'file', filename: 'notes.zip' },
          { type: 'file', mime: 'image/png', filename: 'image.png', url: 'data:image/png;base64,AAA' },
        ]),
        stored('a1', 'assistant', { parentId: 'u1', usage }, [
          { type: 'tool', toolCallId: 't1', name: 'bash', state: 'completed', output: { ok: true }, endedAt: 1_500, render },
        ]),
      ],
    });
    expect(feed.shown).toMatchObject([{ id: 'u1' }, { id: 'a1', parentId: 'u1', usage }]);
    expect(feed.part('u1:file:0')?.file).toEqual({ filename: 'notes.zip' });
    expect(feed.part('u1:file:1')?.file).toEqual({ mime: 'image/png', filename: 'image.png', url: 'data:image/png;base64,AAA' });
    expect(feed.part('a1:tool:0')?.tool).toMatchObject({ state: 'completed', output: { ok: true }, render });
  });

  test('in the middle of a turn continues it', () => {
    Date.now = () => 50_000;
    const feed = new SessionFeed({
      lastSequence: 12, serverNow: 20_000, isStreaming: true, lifecycle: 'busy',
      messages: [stored('u1', 'user'), stored('a1', 'assistant', { parentId: 'u1', text: 'Hello' }, [
        { type: 'text', text: 'Hello' },
        { type: 'tool', toolCallId: 't1', name: 'bash', state: 'running', startedAt: 10_000 },
      ])],
    } as never);
    expect(feed.session.lifecycle).toBe('busy');
    expect(feed.message('a1')?.streaming).toBe(true);
    expect(feed.part('a1:tool:1')).toMatchObject({ streaming: true, tool: { state: 'running', startedAt: 40_000 } });
    feed.text('a1', ' world', { partId: 'a1:text:0' });
    expect(feed.part('a1:text:0')).toMatchObject({ text: 'Hello world', streaming: true });

    // Before the reply starts there is nothing to stream, but the session runs.
    const waiting = readSession({ isStreaming: true, lifecycle: 'busy', messages: [stored('u1', 'user')] });
    expect([waiting.lifecycle, waiting.streamingMessages.size]).toEqual(['busy', 0]);
  });

  test('keeps a retry, a compaction and an extension model choice in progress', () => {
    const retry = { attempt: 2, next: 8_000, message: 'provider unavailable' };
    const compaction = { phase: 'running', reason: 'manual', startedAt: 1_000 };
    expect(readSession({ isStreaming: true, lifecycle: 'retry', retry })).toMatchObject({ lifecycle: 'retry', retry });
    expect(readSession({ compaction } as never)).toMatchObject({ compaction });
    expect(readSession({ session: { id: 's1', directory: '/work', extensionModelSequence: 7 } })).toMatchObject({ extensionModelSequence: 7 });
  });

  test('uses its own model and thinking level, or else those of the last reply', () => {
    const messages = [stored('a1', 'assistant', { model: { providerId: 'p', modelId: 'last' }, thinkingLevel: 'high' })];
    expect(readSession({ messages })).toMatchObject({ model: { providerId: 'p', modelId: 'last' }, thinking: 'high' });
    const session = { id: 's1', directory: '/work', model: { providerId: 'p', modelId: 'own' }, thinking: 'low' as const };
    expect(readSession({ session, messages })).toMatchObject({ model: { providerId: 'p', modelId: 'own' }, thinking: 'low' });
  });
});

// Live events name messages before Pi has stored them. Once a read brings the
// stored ones, the same message must not show twice under two ids.
describe('live events after a read', () => {
  test('continue the stored reply, and new tools join it', () => {
    const feed = new SessionFeed({ messages: [stored('entry', 'assistant', { text: 'Thinking...' })] });
    const live = 'assistant-s1-4';
    feed.text(live, ' and answering', { partId: `${live}:text:0` });
    expect(feed.part('entry:text:0')).toMatchObject({ text: 'Thinking... and answering', streaming: true });
    feed.tool('start', { messageId: live, partId: `${live}:tool` });
    expect(feed.part(`${live}:tool`)?.tool?.name).toBe('bash');
    feed.send('assistant.message.end', { messageId: live, text: 'Thinking... and answering', durationMs: 500 });
    expect(feed.message('entry')).toMatchObject({ streaming: false, durationMs: 500 });
    expect(chat(feed)).toEqual([['entry', 'Thinking... and answering']]);
  });

  for (const [situation, following, startedAt, prompts] of [
    ['is still the last message', [], 1_001, ['entry']],
    ['already has a reply after it, when the event is a replay', [stored('a1', 'assistant', { createdAt: 1_100, durationMs: 80 })], 1_001, ['entry']],
    ['was answered before the same text was sent again', [stored('a1', 'assistant', { createdAt: 1_100, durationMs: 80 })], 2_000, ['entry', 'user-s1-5']],
  ] as const) {
    test(`a prompt whose text ${situation} shows ${prompts.length === 1 ? 'once' : 'twice'}`, () => {
      const feed = new SessionFeed({ messages: [stored('entry', 'user', { text: 'hello' }), ...following] });
      feed.start('user-s1-5', 'user', { text: 'hello', startedAt });
      expect(feed.shown.filter((message) => message.role === 'user').map((message) => message.id)).toEqual([...prompts]);
      feed.start('assistant-s1-6', 'assistant', { parentId: 'user-s1-5', startedAt: 3_000 });
      expect(feed.shown.at(-1)?.parentId).toBe(prompts.at(-1)!);
    });
  }

  test('a reply of a run without a prompt, as an extension starts one, joins the last turn', () => {
    const feed = new SessionFeed({ messages: [stored('entry', 'user'), stored('done', 'assistant', { parentId: 'entry' })] });
    feed.start('assistant-s1-8', 'assistant', { parentId: undefined });
    expect(projectTurnRecords(records(feed)).turns.map(({ assistantMessages }) => assistantMessages.map(({ info }) => info.id)))
      .toEqual([['done', 'assistant-s1-8']]);
  });

  test('a resumed reply joins the stored prompt even when that prompt was never seen live', () => {
    const feed = new SessionFeed({ lastSequence: 10, isStreaming: true, lifecycle: 'busy', messages: [stored('entry', 'user')] });
    feed.start('assistant-s1-11', 'assistant', { parentId: 'user-s1-3' });
    feed.send('assistant.message.end', {
      messageId: 'assistant-s1-11', text: '', error: { code: 'ASSISTANT_ERROR', message: 'upstream error' },
    });
    expect(feed.message('assistant-s1-11')?.parentId).toBe('entry');
    expect(projectTurnRecords(records(feed)).turns[0]?.assistantMessages.map(({ info }) => info.id)).toEqual(['assistant-s1-11']);
  });
});

describe('what the chat shows', () => {
  test('hides an empty failed reply once the turn recovered, but not when it is the outcome', () => {
    const failed = stored('failed', 'assistant', {
      parentId: 'u1', text: '', createdAt: 1_100, error: { code: 'ASSISTANT_ERROR', message: 'temporary' },
    }, []);
    const recovered = stored('ok', 'assistant', { parentId: 'u1', createdAt: 1_200, durationMs: 100 });
    const ids = (messages: ReturnType<typeof stored>[]) => new SessionFeed({ messages }).shown.map((message) => message.id);
    expect(ids([stored('u1', 'user'), failed, recovered])).toEqual(['u1', 'ok']);
    expect(ids([stored('u1', 'user'), failed])).toEqual(['u1', 'failed']);
  });

  test('a streamed token changes only the live message of a long chat', () => {
    const history = Array.from({ length: 100 }, (_, turn) => [
      stored(`u${turn}`, 'user', { createdAt: turn * 2 + 1 }),
      stored(`a${turn}`, 'assistant', { parentId: `u${turn}`, createdAt: turn * 2 + 2, durationMs: 10 }),
    ]).flat();
    const feed = new SessionFeed({ messages: history });
    feed.start('live', 'assistant', { parentId: 'u99', startedAt: 10_000 });
    const session = feed.session;
    const projection = projectSession(session);
    expect(projectSession(session, projection)).toBe(projection);

    feed.text('live', 'streaming');
    const after = projectSession(feed.session, projection);
    expect(after.messages).toHaveLength(201);
    expect(after.messages.filter((message, index) => message !== projection.messages[index]).map((message) => message.id)).toEqual(['live']);
    expect(after.messages.at(-1)?.parts[0]?.text).toBe('streaming');
    expect(feed.part('a1:text:0')).toBe(session.parts.get('a1:text:0')!);
    // Consumers skip rebuilding history from this hint.
    expect(feed.session).toMatchObject({ lastMutationKind: 'part', lastMutatedMessageId: 'live' });
  });
});
