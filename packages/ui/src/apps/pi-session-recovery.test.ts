import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import type { PiSessionStore } from '@/apps/pi-session-store';
import { FakeClock } from '@/lib/pi/__tests__/fake-clock';
import { PiRequestError } from '@/lib/pi/client';
import { projectSession } from '@/lib/pi/event-reducer';
import { getObservedPiStreamEpoch } from '@/lib/pi/transport';
import { getRuntimeKey, switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { useNotificationStore } from '@/sync/notification-store';
import { useSessionActivityTimingStore } from '@/sync/session-activity-timing';
import { FakePi, settle, waitFor, type FakeMessage } from '@/sync/__tests__/fake-pi';

let pi: FakePi;
let clock: FakeClock;
const globals = globalThis as unknown as { window?: EventTarget };
beforeEach(() => { pi = new FakePi(); clock = new FakeClock(); });
afterEach(() => {
  clock.uninstall();
  pi.dispose();
  delete globals.window;
});

const user = (id: string): FakeMessage => ({ id, role: 'user', text: id });
const chat = (store: PiSessionStore, id: string) => store.getState().reducer.bySession.get(id);
const shown = (store: PiSessionStore, id: string) => [...(chat(store, id)?.messages.keys() ?? [])];
const rowOf = (store: PiSessionStore, id: string) => store.getState().catalog.byId.get(id);
const reads = () => pi.requests.filter((request) => request.startsWith('getSession:'));
const lists = () => [...new Set(pi.requests.filter((request) => request.startsWith('listSessions:')))].sort();
/** The daemon answers that it could not replay what this client missed. */
const missEvents = async () => {
  await pi.reconnect();
  await pi.emitSnapshot('open', { resync: true });
};

/** `open` is selected, `side` was opened too, and `/other` was listed. */
const attach = async () => {
  pi.sequence = 5_000;
  pi.add('side', { messages: [user('s1')], lastSequence: 5_000 });
  pi.add('open', { messages: [user('o1')], lastSequence: 5_000 });
  for (const id of ['busy', 'retrying', 'sending', 'idle']) pi.add(id, { directory: '/other' });
  const store = await pi.attach('/repo', 'open');
  await store.ensureHydrated('side');
  await store.refreshDirectoryCatalog('/other');
  pi.requests = [];
  return store;
};
/** The server's transcripts have moved on without this client. */
const moveOn = () => {
  pi.sessions.get('open')!.messages = [user('o2')];
  pi.sessions.get('side')!.messages = [user('s2')];
};

test('a daemon that answers but cannot list sessions is asked less and less often, until it can', async () => {
  clock.install();
  pi.add('s1');
  pi.fail('listSessions', new PiRequestError('DAEMON_REQUEST_FAILED', 'boom'));
  const store = pi.newStore();
  await store.start({ directory: '/repo', sessionId: 's1' });
  const asked = () => pi.requests.filter((request) => request === 'listSessions:/repo').length;
  await clock.advance(0);
  expect([asked(), store.getState().connection]).toEqual([2, 'error']);
  await clock.advance(1_000);
  expect(asked()).toBe(3);
  await clock.advance(6_000);
  expect(asked()).toBe(5);
  pi.recover('listSessions');
  await clock.advance(8_000);
  expect(store.getState()).toMatchObject({ connection: 'ready', selectedSessionId: 's1' });
  expect(asked()).toBe(6);
});

test('the waits of one server do not delay the next one', async () => {
  const runtimeKey = getRuntimeKey();
  // The switch is announced on `window`, which a new store listens to.
  globals.window = new EventTarget();
  const store = pi.newStore();
  try {
    clock.install();
    pi.add('s1');
    pi.fail('listSessions', new PiRequestError('DAEMON_REQUEST_FAILED', 'boom'));
    await store.start({ directory: '/repo', sessionId: 's1' });
    await clock.advance(7_000);
    switchRuntimeEndpoint({ apiBaseUrl: 'http://other.test' });
    pi.fail('listSessions', new PiRequestError('DAEMON_REQUEST_FAILED', 'boom'), true);
    await store.start({ directory: '/repo', sessionId: 's1' });
    expect(store.getState().connection).toBe('error');
    await clock.advance(0);
    expect(store.getState().connection).toBe('ready');
  } finally {
    switchRuntimeEndpoint({ apiBaseUrl: 'http://localhost:0', runtimeKey });
  }
});

describe('a chat chosen while the app still connects through another one', () => {
  const unreadable = new PiRequestError('MALFORMED_SESSION_JSONL', 'broken');
  // The app starts on `first`. Its folder has its own daemon, so it is read once
  // before the event stream opens and once more after it.
  for (const [situation, steps, error] of [
    ['the first one catches up with it', ['choose', 'read first', 'read first again', 'read chosen'], undefined],
    ['the first one catches up with it and it is unreadable', ['choose', 'read first', 'read first again', 'read chosen'], unreadable],
    ['it catches up with the first one', ['read first', 'choose', 'read chosen', 'read first again'], undefined],
  ] as const) {
    test(`is read, and live updates arrive, when ${situation}`, async () => {
      pi.boxes.set('/box', { stream: 'box', epoch: 'box-1', sequence: 0 });
      pi.add('first', { directory: '/box' });
      pi.add('chosen', { directory: '/box', messages: [user('c1')] });
      if (error) pi.fail('getSession:chosen', error);
      const store = pi.newStore();
      const answers = [pi.hold('getSession:first'), pi.hold('getSession:first'), pi.hold('getSession:chosen')];
      const work = [store.start({ directory: '/box', sessionId: 'first' })];
      await settle();
      for (const step of steps) {
        if (step === 'choose') work.push(store.select('chosen'));
        else await answers[['read first', 'read first again', 'read chosen'].indexOf(step)].release();
        await settle();
      }
      await Promise.all(work);

      expect(store.getState().sessionLoadErrorById.get('chosen')).toBe(error);
      expect(shown(store, 'chosen')).toEqual(error ? [] : ['c1']);
      await pi.emit('session.lifecycle', 'chosen', { state: 'busy' });
      expect(rowOf(store, 'chosen')?.lifecycle).toBe('busy');
      expect(pi.streams.filter((stream) => stream.open)).toHaveLength(1);
    });
  }
});

describe('a restarted daemon', () => {
  for (const [situation, notice] of [
    ['its first snapshot', () => pi.restart('open')],
    ['a reconnect', async () => {
      await pi.restart();
      await pi.reconnect();
    }],
    ['connecting again after an error', async (store: PiSessionStore) => {
      pi.unavailable = 'DAEMON_UNAVAILABLE';
      await pi.closeStreams();
      expect(store.getState().connection).toBe('error');
      pi.unavailable = null;
      await pi.restart();
      await store.start({ directory: '/repo', sessionId: 'open' });
    }],
  ] as const) {
    test(`noticed by ${situation} replaces every chat and ends the turns of the old one quietly`, async () => {
      const store = await attach();
      await pi.emit('session.lifecycle', 'busy', { state: 'busy' });
      await pi.emit('session.lifecycle', 'idle', { state: 'busy' });
      await pi.emit('session.lifecycle', 'retrying', { state: 'retry', attempt: 2 });
      expect(rowOf(store, 'retrying')?.lifecycle).toBe('retry');
      const send = pi.hold('sendPrompt');
      const sending = store.prompt('sending', 'hello', 'prompt', undefined, { directory: '/other' });
      await settle();
      pi.requests = [];
      moveOn();
      // The new daemon already runs one of them again.
      pi.sessions.get('busy')!.row = { live: { lifecycle: 'busy', sequence: 1 } };

      const [listing, reread] = [pi.hold('listSessions:/other'), pi.hold('getSession:sending')];
      await notice(store);
      await settle();
      expect(['busy', 'retrying', 'idle'].map((id) => rowOf(store, id)?.lifecycle)).toEqual(['idle', 'idle', 'idle']);
      expect(rowOf(store, 'retrying')?.retry).toBeUndefined();
      expect(useNotificationStore.getState().list).toEqual([]);
      const { startedAt, settledMs } = useSessionActivityTimingStore.getState();
      expect([startedAt.has('busy'), startedAt.has('retrying'), settledMs.has('busy')]).toEqual([false, false, false]);
      const rebuilt = situation === 'connecting again after an error';
      // A prompt this client is still sending decides its own row.
      if (!rebuilt) expect(rowOf(store, 'sending')?.lifecycle).toBe('busy');
      expect(store.getState()).toMatchObject({ selectedSessionId: 'open', connection: 'ready' });

      await reread.release();
      await listing.release();
      expect(rowOf(store, 'busy')?.lifecycle).toBe('busy');
      expect(reads()[0]).toBe('getSession:open');
      await store.ensureHydrated('side');
      expect([shown(store, 'open'), shown(store, 'side')]).toEqual([['o2'], ['s2']]);
      expect(lists()).toEqual(['listSessions:/other', 'listSessions:/repo']);
      expect(getObservedPiStreamEpoch(getRuntimeKey())).toBe('epoch-2');

      // What the old one still had to say is refused, a snapshot too.
      const position = chat(store, 'open')!.lastSequence;
      await pi.emit('session.lifecycle', 'open', { state: 'busy' }, { sequence: 9_000, streamEpoch: 'epoch-1' });
      const { epoch, sequence } = pi;
      Object.assign(pi, { epoch: 'epoch-1', sequence: 9_000 });
      await pi.emitSnapshot('open');
      Object.assign(pi, { epoch, sequence });
      expect(chat(store, 'open')).toMatchObject({ lastSequence: position, lifecycle: 'idle' });
      expect(getObservedPiStreamEpoch(getRuntimeKey())).toBe('epoch-2');
      await send.release();
      await sending;
    });
  }

  test('that no longer has an open session removes it instead of showing it working', async () => {
    const store = await attach();
    await pi.emit('session.lifecycle', 'side', { state: 'busy' });
    pi.sessions.delete('side');
    await pi.restart('open');
    await settle();
    expect(chat(store, 'side')).toBeUndefined();
    expect(rowOf(store, 'side')).toBeUndefined();
  });

  for (const [situation, streamEpoch] of [['names an unknown daemon', 'epoch-9'], ['names none', undefined]] as const) {
    test(`is not assumed from an event that ${situation}`, async () => {
      const store = await attach();
      await pi.emit('session.lifecycle', 'open', { state: 'busy' }, { sequence: 5_001, streamEpoch });
      await settle();
      expect(chat(store, 'open')).toMatchObject({ lastSequence: 5_000, lifecycle: 'idle' });
      expect(shown(store, 'side')).toEqual(['s1']);
    });
  }

  test('is asked again for a chat the old one had just created in an empty folder', async () => {
    const store = await pi.attach('/repo');
    pi.created = { lastSequence: 9_000 };
    const answer = pi.hold('createSession');
    const creating = store.create('New chat', { model: { providerId: 'p', modelId: 'm' } });
    await settle();
    await pi.restart();
    await answer.release();
    const id = await creating;
    // At the old position, everything the new daemon says would be ignored.
    pi.sessions.get(id)!.messages.push({ id: 'a1', role: 'assistant', text: '' });
    await pi.emit('assistant.message.start', id, { messageId: 'a1', role: 'assistant', startedAt: 5 });
    expect(chat(store, id)?.lastSequence).toBe(1);
    expect(shown(store, id)).toEqual(['a1']);
  });

  test('makes answers of the old one unusable', async () => {
    const store = await attach();
    pi.add('stale');
    pi.epoch = 'epoch-0';
    await store.ensureHydrated('stale');
    await store.refreshDirectoryCatalog('/repo');
    expect(chat(store, 'stale')).toBeUndefined();
    expect(rowOf(store, 'stale')).toBeUndefined();
    expect(rowOf(store, 'side')).toBeDefined();
    expect(store.getState().catalog.listStatusByDirectory.get('/repo')).toBe('failed');
  });
});

describe('reconnecting to the same daemon', () => {
  test('that replays every missed event reloads nothing but the open chat', async () => {
    const store = await attach();
    moveOn();
    await pi.reconnect();
    expect(reads()).toEqual(['getSession:open']);
    expect(lists()).toEqual([]);
    expect([shown(store, 'open'), shown(store, 'side')]).toEqual([['o2'], ['s1']]);
  });

  test('that could not replay them reads every open chat and listed folder again', async () => {
    const store = await attach();
    moveOn();
    await missEvents();
    expect(new Set(reads())).toEqual(new Set(['getSession:open', 'getSession:side']));
    expect(lists()).toEqual(['listSessions:/other', 'listSessions:/repo']);
    expect(shown(store, 'side')).toEqual(['s2']);
  });

  test('keeps trying what failed, without holding back or repeating the rest', async () => {
    const store = await attach();
    pi.add('new', { directory: '/other' });
    moveOn();
    pi.fail('listSessions:/other', new PiRequestError('DAEMON_REQUEST_FAILED', 'down'));
    await pi.reconnect();
    clock.now = Date.now();
    clock.install();
    await pi.emitSnapshot('open', { resync: true });
    const connectedWithoutNew = () => [store.getState().connection, rowOf(store, 'new')];
    const owed = ['ready', undefined];
    expect(connectedWithoutNew()).toEqual(owed);
    expect(shown(store, 'side')).toEqual(['s2']);
    expect(rowOf(store, 'busy')).toBeDefined();
    // A healthy stream says nothing about what was missed.
    await pi.heartbeat();
    expect(connectedWithoutNew()).toEqual(owed);

    pi.requests = [];
    await clock.advance(1_000);
    expect(connectedWithoutNew()).toEqual(owed);
    pi.recover('listSessions:/other');
    await clock.advance(1_999);
    expect(connectedWithoutNew()).toEqual(owed);
    await clock.advance(1);
    expect(rowOf(store, 'new')).toBeDefined();
    expect(pi.requests.filter((request) => request !== 'listPendingInput')).toEqual(['listSessions:/other', 'listSessions:/other']);
  });

  test('missing events again while catching up reads again', async () => {
    const store = await attach();
    const first = pi.hold('getSession:side');
    await missEvents();
    moveOn();
    await missEvents();
    await first.release();
    expect(shown(store, 'side')).toEqual(['s2']);
  });

  // The app was suspended during a turn. Events up to the chat's position are not replayed.
  for (const [situation, lifecycle, sequence, sending, expected] of [
    ['ended settles the chat and its row', 'idle', 5_040, false, 'idle'],
    ['still runs keeps it running', 'busy', 5_040, false, 'busy'],
    ['had not started when it was read keeps it running', 'idle', 4_990, false, 'busy'],
    ['is still being sent keeps it running', 'idle', 5_040, true, 'busy'],
  ] as const) {
    test(`a turn that ${situation}`, async () => {
      const store = await attach();
      const send = pi.hold('sendPrompt');
      const prompt = sending ? store.prompt('open', 'hello', 'prompt') : undefined;
      if (!sending) await pi.emit('session.lifecycle', 'open', { state: 'busy' });
      await settle();
      Object.assign(pi.sessions.get('open')!, { lifecycle, lastSequence: sequence });
      await pi.reconnect();
      expect(chat(store, 'open')?.lifecycle).toBe(expected);
      expect(rowOf(store, 'open')?.lifecycle).toBe(expected);
      await send.release();
      await prompt;
    });
  }

  // Pi stores each step of a turn under an id of its own, which only a read tells.
  for (const [situation, older, ended, late] of [
    ['during a turn', false, false, false],
    ['during a turn in a long chat', true, false, false],
    ['after a turn in a long chat', true, true, false],
    ['during a turn, with the read answered after newer events', false, false, true],
  ] as const) {
    test(`shows each step once ${situation}`, async () => {
      const reply = (id: string, text: string, createdAt: number, tool: Array<Record<string, unknown>> = []) => (
        { id, role: 'assistant' as const, text, createdAt, parts: [{ type: 'text', id: `${id}:text:0`, index: 0, text }, ...tool] }
      );
      const session = pi.add('open', {
        messages: [{ id: 'first', role: 'user', text: 'first', createdAt: 1 }],
        older: older ? [{ id: 'older', role: 'user', text: 'older', createdAt: 0 }] : [],
      });
      const store = await pi.attach('/repo', 'open');
      const texts = () => projectSession(chat(store, 'open')!).messages.map(({ role, text }) => `${role}: ${text}`);
      const [prompt, step, last] = ['user-open-1', 'assistant-open-2', 'assistant-open-9'];
      const start = (messageId: string, fields: Record<string, unknown>) => (
        pi.emit('assistant.message.start', 'open', { messageId, role: 'assistant', parentId: prompt, ...fields })
      );
      const say = (messageId: string, delta: string) => (
        pi.emit('assistant.message.delta', 'open', { messageId, partId: `${messageId}:text:0`, contentIndex: 0, delta })
      );
      const finish = async () => {
        await pi.emit('assistant.message.end', 'open', { messageId: last, text: 'Done' });
        await pi.emit('session.lifecycle', 'open', { state: 'idle' });
      };
      await pi.emit('session.lifecycle', 'open', { state: 'busy' });
      await start(prompt, { role: 'user', parentId: undefined, text: 'go', startedAt: 10 });
      await start(step, { startedAt: 11 });
      await say(step, 'Looking');
      await pi.emit('assistant.message.end', 'open', { messageId: step, text: 'Looking', continuing: true });
      const tool = { toolCallId: 'call-1', name: 'read', state: 'completed' };
      await pi.emit('session.tool.start', 'open', { ...tool, messageId: step, partId: `${step}:tool:call-1`, state: 'running' });
      await pi.emit('session.tool.end', 'open', { ...tool, messageId: step, partId: `${step}:tool:call-1`, output: 'x' });
      await start(last, { startedAt: 30 });
      await say(last, 'Do');
      if (ended) await finish();

      session.messages = [
        ...session.messages,
        { id: 'stored-1', role: 'user', text: 'go', createdAt: 10 },
        reply('stored-2', 'Looking', 12, [{ ...tool, type: 'tool', id: 'stored-2:tool:call-1', index: 1, output: 'x' }]),
        ended ? reply('stored-3', 'Done', 35) : reply(last, 'Do', 30),
      ];
      const read = late ? pi.hold('getSession:open') : undefined;
      if (late) await pi.emitSnapshot('open', { resync: true });
      else await pi.reconnect();
      if (!ended) await say(last, 'ne');
      await read?.release();
      const expected = ['user: first', 'user: go', 'assistant: Looking'];
      expect(texts().slice(0, 3)).toEqual(expected);
      if (!ended) await finish();
      expect(texts()).toEqual([...expected, 'assistant: Done']);
    });
  }

  test('after an error happens at once when the chat after a deleted one is shown', async () => {
    const store = await attach();
    pi.unavailable = 'DAEMON_UNAVAILABLE';
    await pi.closeStreams();
    expect(store.getState().connection).toBe('error');
    pi.unavailable = null;
    await store.remove('open');
    await settle();
    expect(store.getState().selectedSessionId).toBe('side');
    expect([store.getState().connection, store.getState().error]).toEqual(['ready', null]);
  });

  test('that no longer accepts the login says so, and stops trying', async () => {
    const store = await attach();
    pi.unauthorized = true;
    await pi.closeStreams();
    const opened = pi.streams.length;
    await settle();
    expect(store.getState()).toMatchObject({ connection: 'error', error: { code: 'DAEMON_AUTH_FAILED' } });
    expect(pi.streams.length).toBe(opened);
  });

  test('changes nothing once the server was switched', async () => {
    const store = await attach();
    const read = pi.hold('getSession:open');
    const opened = pi.streams.length;
    await pi.closeStreams();
    await waitFor(() => reads().length > 0);
    store.clear();
    await read.release();
    expect(store.getState().reducer.bySession.size).toBe(0);
    expect(store.getState()).toMatchObject({ selectedSessionId: null, error: null });
    expect(pi.streams.slice(opened).filter((stream) => stream.open)).toEqual([]);

    // The other server has its own daemon.
    pi.epoch = 'other-1';
    await store.open('/repo', 'open');
    expect(await store.refreshDirectoryCatalog('/other')).toEqual({ ok: true });
    expect(store.getState().catalog.listStatusByDirectory.get('/other')).toBe('ready');
  });
});
