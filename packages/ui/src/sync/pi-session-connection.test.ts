import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import type { PiSessionStore } from '@/apps/pi-session-store';
import { PiRequestError } from '@/lib/pi/client';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { PI_TRANSCRIPT_EVICTION_SOFT_CAP } from '@/sync/pi-session/types';
import { useNotificationStore } from '@/sync/notification-store';
import { getRevertNavigation } from '@/sync/revert-navigation-store';
import { useSessionActivityTimingStore } from '@/sync/session-activity-timing';

import { FakePi, listedIds, settle, waitFor, type FakeMessage } from './__tests__/fake-pi';

let pi: FakePi;
beforeEach(() => { pi = new FakePi(); });
afterEach(() => pi.dispose());

const user = (id: string, text = id): FakeMessage => ({ id, role: 'user', text });
const assistant = (id: string, text = id): FakeMessage => ({ id, role: 'assistant', text });

const chat = (store: PiSessionStore, id: string) => store.getState().reducer.bySession.get(id);
/** What the chat shows: one entry per distinct message, in order. */
const shown = (store: PiSessionStore, id: string): string[] => {
  const session = chat(store, id);
  return [...new Set([...(session?.messages.values() ?? [])].map((message) => {
    const parts = (session?.partOrder.get(message.id) ?? []).map((part) => session?.parts.get(part)?.text ?? '');
    return `${message.id}: ${parts.join('') || message.text}`;
  }))];
};
const isHydrated = (store: PiSessionStore, id: string) => store.getState().hydratedSessionIds.has(id);
const loadError = (store: PiSessionStore, id: string) => store.getState().sessionLoadErrorById.get(id)?.code;
const openStreams = () => pi.streams.filter((stream) => stream.open).length;

const codeOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error instanceof PiRequestError ? error.code : String(error);
  }
  return undefined;
};

const withRandomUuid = async (randomUUID: unknown, run: () => Promise<void>): Promise<void> => {
  const original = Object.getOwnPropertyDescriptor(crypto, 'randomUUID');
  Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: randomUUID });
  try {
    await run();
  } finally {
    if (original) Object.defineProperty(crypto, 'randomUUID', original);
    else Reflect.deleteProperty(crypto, 'randomUUID');
  }
};

describe('sending a prompt', () => {
  for (const [delivery, request] of [
    ['prompt', 'sendPrompt'],
    ['steer', 'sendSteer'],
    ['followUp', 'sendFollowUp'],
  ] as const) {
    test(`${delivery} sends distinct ids without randomUUID on LAN HTTP`, async () => {
      pi.add('s1');
      const store = await pi.attach('/repo', 's1');
      await withRandomUuid(undefined, async () => {
        await store.prompt('s1', 'one', delivery);
        await store.prompt('s1', 'two', delivery);
      });
      const ids = pi.inputs.get(request)!.map(([input]) => (input as { messageId: string }).messageId);
      expect(/^msg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ids[0])).toBe(true);
      expect(ids[1]).not.toBe(ids[0]);
    });
  }

  test('a retried follow-up keeps its identity and the folder it was written in', async () => {
    pi.add('s1');
    const store = await pi.attach('/repo', 's1');
    await store.focusProject('/other-project', null);
    const options = { operationId: 'intent', directory: '/repo', runtimeKey: getRuntimeKey() };
    await store.prompt('s1', 'follow up', 'followUp', undefined, options);
    await store.prompt('s1', 'follow up', 'followUp', undefined, options);
    const [first, retry] = pi.inputs.get('sendFollowUp')!;
    expect(first).toMatchObject([
      { operationId: 'intent', messageId: 'msg_intent' },
      { directory: '/repo' },
    ]);
    expect(retry).toEqual(first);
  });

  test('a prompt that could not be given an id is never shown as running', async () => {
    pi.add('s1');
    const store = await pi.attach('/repo', 's1');
    await withRandomUuid(() => { throw new Error('random source failed'); }, async () => {
      expect(await codeOf(store.prompt('s1', 'hello', 'prompt'))).toContain('random source failed');
    });
    expect(chat(store, 's1')?.lifecycle).toBe('idle');
    expect(store.getState().catalog.byId.get('s1')?.lifecycle).toBe('idle');
    expect(pi.inputs.has('sendPrompt')).toBe(false);
  });

  for (const [situation, streamEpoch, seeded, requests] of [
    ['the current daemon seeds the chat', 'epoch-1', ['notice: Plan mode ready'], ['sendPrompt']],
    ['a previous daemon is read again', 'epoch-0', [], ['getSession', 'sendPrompt']],
  ] as const) {
    test(`a create answer from ${situation} before the first prompt`, async () => {
      pi.add('open');
      const store = await pi.attach('/repo', 'open');
      // An extension wrote an entry while the session was being created.
      pi.created = {
        detail: { streamEpoch },
        messages: [{ id: 'notice', role: 'extension', customType: 'plan', text: 'Plan mode ready' }],
      };
      const id = await store.create('New chat', { select: false });
      expect(isHydrated(store, id)).toBe(seeded.length > 0);
      expect(shown(store, id)).toEqual(seeded);
      pi.sessions.get(id)!.detail = {};
      pi.requests = [];
      await store.prompt(id, 'hello', 'prompt', undefined, { knownEmptyTranscript: true });
      expect(pi.requests.map((request) => request.split(':')[0])).toEqual(requests);
      expect(chat(store, id)?.lifecycle).toBe('busy');
    });
  }

  test('a prompt to a chat with no transcript here reads the history first and moves the chat to the top', async () => {
    pi.add('open');
    pi.add('s1', { messages: [user('u-old', 'prior prompt')] });
    const store = await pi.attach('/repo', 'open');
    await store.prompt('s1', 'how are you?', 'prompt');
    expect(pi.requests).toEqual(['getSession:s1', 'sendPrompt:s1']);
    expect(chat(store, 's1')?.lifecycle).toBe('busy');
    expect(shown(store, 's1')).toEqual(['u-old: prior prompt']);
    expect(listedIds(store)).toEqual(['s1', 'open']);

    // With the history here, the next prompt is only a send.
    pi.requests = [];
    await store.prompt('s1', 'again', 'prompt');
    expect(pi.requests).toEqual(['sendPrompt:s1']);
    expect(shown(store, 's1')).toEqual(['u-old: prior prompt']);
  });

  test('a prompt another instance rejects as in use locks that chat', async () => {
    pi.add('s1');
    const store = await pi.attach('/repo', 's1');
    pi.fail('sendPrompt', new PiRequestError('SESSION_IN_USE', 'in use', 409));
    expect(await codeOf(store.prompt('s1', 'hello', 'prompt'))).toBe('SESSION_IN_USE');
    expect(loadError(store, 's1')).toBe('SESSION_IN_USE');
    expect(chat(store, 's1')?.lifecycle).toBe('error');
  });

  test('an idle listing settles a command whose events were all missed', async () => {
    const session = pi.add('s1', { messages: [user('u1')], model: { providerId: 'old', modelId: 'old' }, thinking: 'low' });
    const store = await pi.attach('/repo', 's1');
    await store.prompt('s1', 'use the big model', 'prompt');

    // A snapshot the daemon took before it saw the prompt settles nothing.
    await pi.emitSnapshot('s1');
    expect(chat(store, 's1')?.lifecycle).toBe('busy');

    // The command changed the model and finished; no event reached this client.
    pi.sequence += 5;
    Object.assign(session, { model: { providerId: 'new', modelId: 'new' }, thinking: 'max', lastSequence: pi.sequence });
    session.row = { live: { lifecycle: 'idle', isStreaming: false, sequence: pi.sequence } };
    await store.refreshDirectoryCatalog('/repo');
    await settle();
    expect(chat(store, 's1')).toMatchObject({
      lifecycle: 'idle',
      model: { providerId: 'new', modelId: 'new' },
      thinking: 'max',
    });
  });
});

describe('focus and selection', () => {
  test('moving to another folder reads only the chat opened there and keeps the first one', async () => {
    pi.add('a', { directory: '/repo-a', messages: [user('u1')] });
    pi.add('b', { directory: '/repo-b' });
    const store = await pi.attach('/repo-a', 'a');
    await store.select('b', '/repo-b');
    expect(store.getState()).toMatchObject({ directory: '/repo-b', selectedSessionId: 'b', connection: 'ready' });
    expect(pi.requests).toEqual(['selectProject:/repo-b', 'listSessions:/repo-b', 'getSession:b']);
    // Coming back needs no read, and nothing reopened the event stream.
    pi.requests = [];
    await store.select('a', '/repo-a');
    expect(pi.requests.filter((request) => request.startsWith('getSession'))).toEqual([]);
    expect(shown(store, 'a')).toEqual(['u1: u1']);
    expect(pi.streams).toHaveLength(1);
  });

  test('an older page is asked for once, survives a failure, and goes before what is shown', async () => {
    pi.add('s1', { messages: [user('new')], older: [user('old')] });
    const store = await pi.attach('/repo', 's1');
    const before = chat(store, 's1');
    pi.fail('getSessionMessages', new PiRequestError('DAEMON_UNAVAILABLE'));
    expect(await codeOf(store.loadOlderMessages('s1'))).toBe('DAEMON_UNAVAILABLE');
    expect(chat(store, 's1')).toBe(before);

    pi.recover('getSessionMessages');
    pi.requests = [];
    const more = await Promise.all([store.loadOlderMessages('s1'), store.loadOlderMessages('s1')]);
    expect(more).toEqual([false, false]);
    expect(pi.requests).toEqual(['getSessionMessages:s1']);
    expect(shown(store, 's1')).toEqual(['old: old', 'new: new']);
    expect(chat(store, 's1')?.beforeCursor).toBeUndefined();
  });

  test('a chat chosen before the first open stays chosen, under any spelling of the folder', async () => {
    pi.add('y');
    pi.add('x');
    const store = pi.newStore();
    await store.select('x');
    await store.open('/repo/', null);
    expect(store.getState().selectedSessionId).toBe('x');
    await store.select('y');
    await store.select('x');
    expect(store.lastSelectedSessionForDirectory('/repo')).toBe('x');
    expect(store.lastSelectedSessionForDirectory('/repo/')).toBe('x');
  });

  // Each row chooses `x` at a different moment of a focus that would pick another chat.
  for (const [situation, held, preferred] of [
    ['while the list is loading', 'listSessions', null],
    ['while the preferred chat is looked up', 'getSession:old', 'old'],
    ['inside the focus notification', null, null],
  ] as const) {
    test(`a chat chosen ${situation} wins over the focus`, async () => {
      pi.add('y');
      pi.add('x');
      pi.add('old', { directory: '/somewhere-else' });
      const store = await pi.attach('/other');
      const answer = held ? pi.hold(held) : null;
      const unsubscribe = store.subscribe(() => {
        const { directory, sessionsListStatus } = store.getState();
        if (!held && directory === '/repo' && sessionsListStatus === 'loading') void store.select('x', '/repo');
      }, 'chrome');
      const focus = store.focusProject('/repo', preferred);
      await settle();
      if (held) await store.select('x', '/repo');
      await answer?.release();
      await focus;
      unsubscribe();
      expect(store.getState()).toMatchObject({ directory: '/repo', selectedSessionId: 'x', sessionsListStatus: 'ready' });
      expect(isHydrated(store, 'x')).toBe(true);
    });
  }

  test('a folder whose list fails says so instead of looking empty, and leaves the rest alone', async () => {
    pi.add('a', { directory: '/repo-a' });
    const store = await pi.attach('/repo-a', 'a');
    pi.fail('listSessions:/repo-b', new PiRequestError('DAEMON_UNAVAILABLE'));
    await store.focusProject('/repo-b', null);
    expect(store.getState()).toMatchObject({ sessionsListStatus: 'failed', connection: 'ready' });
    expect(listedIds(store)).toEqual([]);
    expect(store.getState().error?.code).toBe('DAEMON_UNAVAILABLE');
    expect(isHydrated(store, 'a')).toBe(true);
    expect(openStreams()).toBe(1);
  });

  test('an empty folder is pending until its list says it is empty', async () => {
    pi.add('a', { directory: '/repo-a' });
    const store = await pi.attach('/repo-a', 'a');
    const focus = store.focusProject('/repo-b', null);
    expect(store.getState()).toMatchObject({ directory: '/repo-b', focusPending: true, sessionsListStatus: 'loading' });
    await focus;
    expect(store.getState()).toMatchObject({ focusPending: false, sessionsListStatus: 'ready', error: null });
  });

  test('opening a chat beside the selected one shares its read and does not move the selection', async () => {
    pi.add('parent');
    pi.add('child', { model: { providerId: 'p', modelId: 'm' }, thinking: 'high' });
    const store = await pi.attach('/repo', 'parent');
    const answer = pi.hold('getSession:child');
    const opened = [store.ensureHydrated('child'), store.ensureHydrated('child')];
    await answer.release();
    await Promise.all(opened);
    expect(store.getState()).toMatchObject({ selectedSessionId: 'parent', directory: '/repo' });

    // Selecting it later, still empty, needs no second read.
    await store.select('child');
    expect(pi.requests).toEqual(['getSession:child']);
    expect(chat(store, 'child')).toMatchObject({ model: { providerId: 'p', modelId: 'm' }, thinking: 'high' });
  });
});

describe('starting', () => {
  test('without projects connects without adopting a folder', async () => {
    const store = pi.newStore();
    await store.start();
    expect(store.getState()).toMatchObject({ connection: 'ready', directory: null, error: null });

    // The new-session screen's hidden session reports itself before any folder is known.
    const unhandled: unknown[] = [];
    const note = (error: unknown) => unhandled.push(error);
    process.on('unhandledRejection', note);
    await pi.emitSnapshot('draft');
    await settle();
    process.off('unhandledRejection', note);
    expect(unhandled).toEqual([]);
    expect(store.getState().error).toBeNull();
  });

  test('a second start only changes the folder', async () => {
    pi.add('b', { directory: '/repo-b' });
    const store = pi.newStore();
    await store.start();
    await store.start({ directory: '/repo-b', sessionId: 'b' });
    expect(store.getState()).toMatchObject({ directory: '/repo-b', selectedSessionId: 'b', connection: 'ready' });
    expect(pi.streams).toHaveLength(1);
  });

  test('a link finds the folder the session is really in instead of trying a stale one', async () => {
    pi.add('s1', { directory: '/server/repo' });
    pi.fail('listSessions:C:/stale-home', new PiRequestError('INVALID_ARGUMENT', 'no such folder'));
    const store = pi.newStore();
    await store.start({ directory: 'C:/stale-home', sessionId: 's1', sessionDirectoryKnown: false });
    expect(store.getState()).toMatchObject({ directory: '/server/repo', selectedSessionId: 's1', connection: 'ready' });
    expect(pi.requests).not.toContain('selectProject:C:/stale-home');
  });

  test('when the folder used last is gone, a link opens its session, and without one no folder is shown', async () => {
    pi.add('s1', { directory: '/server/repo' });
    pi.fail('selectProject:/gone', new PiRequestError('INVALID_ARGUMENT', 'no such folder', 400));
    let store = pi.newStore();
    await store.start({ directory: '/gone' });
    expect(store.getState()).toMatchObject({ directory: null, selectedSessionId: null, connection: 'ready', error: null });
    store = pi.newStore();
    await store.start({ directory: '/gone', sessionId: 's1' });
    expect(store.getState()).toMatchObject({ directory: '/server/repo', selectedSessionId: 's1', connection: 'ready', error: null });
    expect(pi.requests.filter((request) => request === 'getSession:s1')).toHaveLength(1);
    // A phone can focus the folder before the link reaches the store.
    store = pi.newStore();
    void store.focusProject('/gone');
    await store.start({ directory: '/gone', sessionId: 's1' });
    await settle();
    expect(store.getState()).toMatchObject({ directory: '/server/repo', selectedSessionId: 's1', connection: 'ready' });
  });

  test('a link that knows its folder reads the list and the session once', async () => {
    pi.add('s1');
    await pi.newStore().start({ directory: '/repo', sessionId: 's1' });
    expect(pi.requests.filter((request) => /^(listSessions|getSession)/.test(request)).sort())
      .toEqual(['getSession:s1', 'listSessions:/repo']);
  });

  test('a link to an unreadable transcript fails that chat and keeps its row (#309)', async () => {
    pi.add('broken');
    pi.add('alive');
    pi.fail('getSession:broken', new PiRequestError('MALFORMED_SESSION_JSONL', 'unreadable', 503));
    const store = pi.newStore();
    await store.start({ directory: '/repo', sessionId: 'broken' });
    await settle();
    expect(store.getState()).toMatchObject({ connection: 'ready', error: null, selectedSessionId: 'broken' });
    expect(listedIds(store)).toContain('broken');
    expect(store.isDeleted('broken')).toBe(false);
    expect(loadError(store, 'broken')).toBe('MALFORMED_SESSION_JSONL');
    expect(openStreams()).toBe(1);
  });

  test('a daemon still starting is an error, not an empty list, until the held stream opens', async () => {
    pi.holdStreams = true;
    pi.unavailable = 'DAEMON_STARTING';
    const store = pi.newStore();
    await store.start();
    await settle();
    expect(store.getState().connection).toBe('error');
    expect(store.getState().error?.code).toBe('DAEMON_STARTING');
    // Nothing was received yet, so the stream must not claim a position.
    expect(pi.streams).toHaveLength(1);
    expect([...pi.streams[0].url.searchParams.keys()]).not.toContain('fromSequence');
    expect([...pi.streams[0].url.searchParams.keys()]).not.toContain('streamEpoch');

    pi.unavailable = null;
    await pi.heartbeat();
    expect(store.getState()).toMatchObject({ connection: 'ready', error: null });
  });

  test('a daemon that fails to start replaces the starting state when its held stream closes', async () => {
    pi.holdStreams = true;
    pi.unavailable = 'DAEMON_STARTING';
    const store = pi.newStore();
    await store.connectWithoutProject();
    await settle();
    pi.unavailable = 'DAEMON_UNAVAILABLE';
    await pi.closeStreams();
    expect(store.getState().connection).toBe('error');
    expect(store.getState().error?.code).toBe('DAEMON_UNAVAILABLE');
  });
});

describe('losing the daemon', () => {
  test('a server too old to connect to says so once instead of retrying forever', async () => {
    pi.epoch = undefined;
    pi.add('s1');
    const store = await pi.attach('/repo', 's1');
    expect(store.getState().error?.code).toBe('DAEMON_PROTOCOL_MISMATCH');
    expect(/Update the server/.test(store.getState().error!.message)).toBe(true);
    expect(pi.streams).toHaveLength(0);
  });

  test('the stream keeps retrying from the newest event and clears the error when it is back', async () => {
    pi.add('s1');
    pi.add('s2');
    const store = await pi.attach('/repo', 's1');
    await pi.emit('session.updated', 's2', { title: 'two' }, { sequence: 18 });
    await pi.emit('session.updated', 's1', { title: 'one' }, { sequence: 9 });
    pi.unavailable = 'DAEMON_UNAVAILABLE';
    await pi.closeStreams();
    expect(store.getState().connection).toBe('error');
    pi.unavailable = null;
    await waitFor(() => store.getState().connection === 'ready');
    expect(store.getState().error).toBeNull();
    expect(pi.streams.at(-1)!.url.searchParams.get('fromSequence')).toBe('18');
    expect(chat(store, 's1')).toBeDefined();
  });

  test('sending to a loaded chat during an outage checks the daemon instead of assuming it is back', async () => {
    pi.add('s1');
    const store = await pi.attach('/repo', 's1');
    pi.unavailable = 'DAEMON_UNAVAILABLE';
    store.reportError(new PiRequestError('DAEMON_UNAVAILABLE'));
    await store.prompt('s1', 'hello', 'prompt');
    expect(store.getState().connection).toBe('error');
  });
});

describe('a chat that cannot be read', () => {
  const attachWithTwo = async () => {
    pi.add('alive');
    pi.add('s1');
    return pi.attach('/repo', 'alive');
  };

  test('a runtime conflict is retried at once', async () => {
    const store = await attachWithTwo();
    pi.fail('getSession:s1', new PiRequestError('SESSION_RUNTIME_CONFLICT', 'owned', 400), true);
    await store.select('s1');
    expect(pi.requests).toEqual(['getSession:s1', 'getSession:s1']);
    expect(store.getState()).toMatchObject({ connection: 'ready', error: null });
    expect(isHydrated(store, 's1')).toBe(true);
  });

  for (const code of ['SESSION_IN_USE', 'DAEMON_UNAVAILABLE'] as const) {
    test(`${code} fails only that chat, until selecting it again works`, async () => {
      const store = await attachWithTwo();
      pi.fail('getSession:s1', new PiRequestError(code, 'failed', 409));
      await store.select('s1');
      expect(store.getState()).toMatchObject({ connection: 'ready', focusPending: false, selectedSessionId: 's1' });
      expect(loadError(store, 's1')).toBe(code);
      expect(isHydrated(store, 's1')).toBe(false);
      expect(isHydrated(store, 'alive')).toBe(true);
      expect(openStreams()).toBe(1);

      pi.recover('getSession:s1');
      await store.select('s1');
      expect(isHydrated(store, 's1')).toBe(true);
      expect(loadError(store, 's1')).toBeUndefined();
    });
  }

  test('a session that no longer exists is removed and the next chat opens', async () => {
    const store = await attachWithTwo();
    pi.sessions.delete('s1');
    await store.select('s1');
    expect(store.getState()).toMatchObject({ connection: 'ready', focusPending: false, selectedSessionId: 'alive' });
    expect(store.isDeleted('s1')).toBe(true);
    expect(loadError(store, 's1')).toBeUndefined();
  });
});

describe('reading a chat while events arrive', () => {
  test('a read during a turn keeps the live reply, and the next one replaces it with the full text', async () => {
    const session = pi.add('s1', { messages: [assistant('old', 'prior')] });
    const store = await pi.attach('/repo', 's1');
    await pi.emit('session.lifecycle', 's1', { state: 'busy' });
    await pi.emit('assistant.message.start', 's1', { messageId: 'user-s1-2', role: 'user', text: 'write a poem', startedAt: 2 });
    await pi.emit('assistant.message.start', 's1', { messageId: 'a1', role: 'assistant', parentId: 'user-s1-2', startedAt: 3 });
    await pi.emit('assistant.message.delta', 's1', { messageId: 'a1', contentIndex: 0, delta: 'half' });

    // The prompt is stored by now, so a read has it under its own id; the running reply keeps its live one.
    session.messages.push(user('entry-user', 'write a poem'), assistant('a1', 'half'));
    await pi.emitSnapshot('s1');
    expect(shown(store, 's1')).toEqual(['old: prior', 'entry-user: write a poem', 'a1: half']);
    expect(chat(store, 's1')?.lifecycle).toBe('busy');
    expect(chat(store, 's1')?.streamingMessages.has('a1')).toBe(true);

    // The rest of the reply was lost with the replay window.
    session.messages.splice(-1, 1, assistant('a1', 'half plus the rest'));
    session.lifecycle = 'idle';
    await pi.emitSnapshot('s1');
    expect(shown(store, 's1')).toEqual(['old: prior', 'entry-user: write a poem', 'a1: half plus the rest']);
    expect(chat(store, 's1')?.lifecycle).toBe('idle');
  });

  test('a read answered before newer events does not undo them, nor does a late older event', async () => {
    const session = pi.add('s1', { messages: [user('u1')], lifecycle: 'busy' });
    const store = await pi.attach('/repo', 's1');
    await pi.emit('assistant.message.start', 's1', { messageId: 'a1', role: 'assistant', startedAt: 2 });
    session.messages.push(assistant('a1', 'half'));
    const stale = pi.hold('getSession:s1');
    await pi.emitSnapshot('s1');
    await pi.emit('assistant.message.end', 's1', { messageId: 'a1', text: 'final' });
    await pi.emit('session.lifecycle', 's1', { state: 'idle' });
    await stale.release();
    expect(shown(store, 's1')).toEqual(['u1: u1', 'a1: final']);
    expect(chat(store, 's1')?.lifecycle).toBe('idle');

    await pi.emit('session.error', 's1', { code: 'ASSISTANT_ERROR', message: 'old' }, { sequence: 1 });
    expect(chat(store, 's1')?.lifecycle).toBe('idle');
  });

  for (const lifecycle of ['busy', 'retry'] as const) {
    test(`a ${lifecycle} snapshot restores how long the turn has been running`, async () => {
      pi.add('s1', { lifecycle });
      await pi.attach('/repo', 's1');
      const serverNow = Date.now();
      await pi.emitSnapshot('s1', { runStartedAt: serverNow - 75_000, serverNow });
      const startedAt = useSessionActivityTimingStore.getState().startedAt.get('s1');
      expect(Date.now() - startedAt!).toBeGreaterThanOrEqual(75_000);
    });
  }

  test('only a background chat that was running is marked as unread when it finishes', async () => {
    pi.add('open');
    pi.add('background');
    await pi.attach('/repo', 'open');
    const unseen = (id: string) => useNotificationStore.getState().unseenCount[id] ?? 0;
    await pi.emit('session.lifecycle', 'background', { state: 'idle' });
    expect(unseen('background')).toBe(0);
    for (const id of ['background', 'open']) {
      await pi.emit('session.lifecycle', id, { state: 'busy' });
      await pi.emit('session.lifecycle', id, { state: 'idle' });
    }
    expect(unseen('background')).toBe(1);
    expect(unseen('open')).toBe(0);
  });
});

describe('dropping idle transcripts', () => {
  const openMany = async (store: PiSessionStore, prefix = 'idle') => {
    for (let index = 0; index < PI_TRANSCRIPT_EVICTION_SOFT_CAP + 4; index += 1) {
      pi.add(`${prefix}-${index}`);
      await store.ensureHydrated(`${prefix}-${index}`);
    }
    await settle();
    expect(store.getState().reducer.bySession.size <= PI_TRANSCRIPT_EVICTION_SOFT_CAP).toBe(true);
  };

  for (const [situation, name, payload] of [
    ['needs input', 'session.input', { pending: { count: 1, kind: 'input', since: 5 } }],
    ['has an open dialog', 'extension.dialog', { requestId: 'r1', method: 'confirm', title: 'Proceed?' }],
    ['is running', 'session.lifecycle', { state: 'busy' }],
    ['is retrying', 'session.lifecycle', { state: 'retry' }],
  ] as const) {
    test(`keeps the oldest chat when it ${situation}`, async () => {
      pi.add('oldest', { messages: [user('u1')] });
      pi.add('plain', { messages: [user('u1')] });
      const store = await pi.attach('/repo', 'plain');
      await store.ensureHydrated('oldest');
      await pi.emit(name, 'oldest', payload);
      pi.add('selected');
      await store.select('selected');
      await openMany(store);
      expect(chat(store, 'oldest')).toBeDefined();
      expect(chat(store, 'selected')).toBeDefined();
      expect(chat(store, 'plain')).toBeUndefined();
    });
  }

  test('a dropped chat gets its history back when an event arrives for it', async () => {
    pi.add('open');
    const session = pi.add('s1', { messages: [user('u-old', 'prior prompt')], lastSequence: 8 });
    pi.sequence = 8;
    const store = await pi.attach('/repo', 'open');
    await store.ensureHydrated('s1');
    await openMany(store);
    expect(chat(store, 's1')).toBeUndefined();

    session.lifecycle = 'busy';
    session.messages.push(user('u-new', 'how are you?'));
    await pi.emit('assistant.message.start', 's1', { messageId: 'user-s1-9', role: 'user', text: 'how are you?', startedAt: 9 });
    expect(shown(store, 's1')).toEqual(['u-old: prior prompt', 'u-new: how are you?']);
  });
});

test('going back twice remembers the first leaf, and returning to it clears the way back', async () => {
  pi.add('s1', { messages: [user('u1'), assistant('a1'), user('u2'), assistant('a2'), user('u3'), assistant('a3')] });
  const store = await pi.attach('/repo', 's1');
  await store.navigate('s1', 'u2');
  expect(shown(store, 's1')).toEqual(['u1: u1', 'a1: a1']);
  expect(getRevertNavigation('s1')?.previousLeafId).toBe('a3');

  await store.navigate('s1', 'u3');
  expect(getRevertNavigation('s1')?.previousLeafId).toBe('a3');
  expect(getRevertNavigation('s1')?.abandoned.map((message) => message.id)).toEqual(['u3', 'a3']);

  await store.navigate('s1', 'a3');
  expect(getRevertNavigation('s1')).toBeUndefined();
});
