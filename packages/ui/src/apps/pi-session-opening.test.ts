import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import type { PiSessionStore } from '@/apps/pi-session-store';
import { piMessageToRecord } from '@/lib/chat/pi-to-renderable';
import { PiRequestError } from '@/lib/pi/client';
import { FakePi, listedIds, settle, type FakeMessage } from '@/sync/__tests__/fake-pi';

let pi: FakePi;
beforeEach(() => { pi = new FakePi(); });
afterEach(() => pi.dispose());

const user = (id: string): FakeMessage => ({ id, role: 'user', text: id });
const chat = (store: PiSessionStore, id: string) => store.getState().reducer.bySession.get(id);
const shown = (store: PiSessionStore, id: string) => [...(chat(store, id)?.messages.keys() ?? [])];
const isHydrated = (store: PiSessionStore, id: string) => store.getState().hydratedSessionIds.has(id);
const reads = (id: string) => pi.requests.filter((request) => request === `getSession:${id}`).length;

describe('opening a session as the app starts', () => {
  for (const [situation, unlisted] of [['in its folder\'s list', false], ['not in the list yet', true]] as const) {
    test(`that is ${situation} reads it once, without waiting for the list`, async () => {
      pi.add('other');
      pi.add('s1', { messages: [user('u1')], unlisted });
      const store = pi.newStore();
      const list = pi.hold('listSessions');
      const opening = store.open('/repo', 's1');
      await settle();
      expect(reads('s1')).toBe(1);
      expect(listedIds(store)).toEqual([]);
      await list.release();
      await opening;
      expect(shown(store, 's1')).toEqual(['u1']);
      expect(isHydrated(store, 's1')).toBe(true);
      expect(store.getState()).toMatchObject({ selectedSessionId: 's1', connection: 'ready' });
      expect(listedIds(store).sort()).toEqual(['other', 's1']);
      expect(reads('s1')).toBe(1);
    });
  }

  test('from the wrong folder moves to the one it is in, with the same read', async () => {
    pi.add('other');
    pi.add('s1', { directory: '/moved', messages: [user('u1')] });
    const store = pi.newStore();
    await store.open('/repo', 's1');
    expect(store.getState()).toMatchObject({ directory: '/moved', selectedSessionId: 's1' });
    expect(shown(store, 's1')).toEqual(['u1']);
    expect(reads('s1')).toBe(1);
  });

  test('with no folder open yet opens the one it is in', async () => {
    pi.add('s1', { directory: '/moved', messages: [user('u1')] });
    const store = pi.newStore();
    await store.connectWithoutProject();
    await store.select('s1');
    expect(store.getState()).toMatchObject({ directory: '/moved', selectedSessionId: 's1' });
    expect(shown(store, 's1')).toEqual(['u1']);
  });

  test('loses to another one opened meanwhile', async () => {
    pi.add('s1');
    pi.add('s2', { directory: '/other' });
    const store = pi.newStore();
    const [list, read] = [pi.hold('listSessions:/repo'), pi.hold('getSession:s1')];
    const first = store.open('/repo', 's1');
    await settle();
    await store.open('/other', 's2');
    await list.release();
    await read.release();
    await first;
    expect(store.getState()).toMatchObject({ directory: '/other', selectedSessionId: 's2' });
    expect(isHydrated(store, 's2')).toBe(true);
    expect(chat(store, 's1')).toBeUndefined();
    expect(reads('s1')).toBe(1);
  });

  test('does not come back with its folder once no folder is shown', async () => {
    pi.add('s1', { directory: '/other' });
    const store = await pi.attach('/repo');
    const list = pi.hold('listSessions:/other');
    const focusing = store.focusProject('/other', 's1');
    await settle();
    await store.focusProject(null);
    await list.release();
    await focusing;
    expect(store.getState()).toMatchObject({ directory: null, sessionsListStatus: 'idle', focusPending: false });
  });

  test('that cannot be read says so in its chat, and leaves the rest of the app alone', async () => {
    pi.add('s1');
    pi.fail('getSession', new PiRequestError('DAEMON_REQUEST_FAILED', 'boom'));
    const store = await pi.attach('/repo', 's1');
    expect(store.getState()).toMatchObject({ connection: 'ready', error: null, selectedSessionId: 's1', focusPending: false });
    expect(store.getState().sessionLoadErrorById.get('s1')?.message).toContain('boom');
    expect(isHydrated(store, 's1')).toBe(false);
    await settle();
    expect(pi.requests).toEqual([]);
    pi.recover('getSession');
    await store.select('s1');
    expect(isHydrated(store, 's1')).toBe(true);
  });

  test('leaves nothing behind when the server is switched first', async () => {
    pi.add('s1');
    const store = pi.newStore();
    const [list, read] = [pi.hold('listSessions'), pi.hold('getSession')];
    const opening = store.open('/repo', 's1');
    await settle();
    store.clear();
    // A rejection nobody handles fails the test run.
    await read.fail(new PiRequestError('INVALID_SESSION', 'gone', 404));
    await list.release();
    await opening;
    expect(store.isDeleted('s1')).toBe(false);
    expect(store.getState()).toMatchObject({ selectedSessionId: null });
    expect(listedIds(store)).toEqual([]);
  });

  test('reads it again when the daemon restarted after the first read', async () => {
    const session = pi.add('s1', { messages: [user('old')], lastSequence: 90 });
    const store = await pi.attach('/repo', 's1');
    pi.unavailable = 'DAEMON_UNAVAILABLE';
    await pi.closeStreams();
    pi.unavailable = null;
    const opening = store.open('/repo', 's1');
    await pi.restart();
    session.messages = [user('new')];
    await opening;
    expect(shown(store, 's1')).toEqual(['new']);
    expect(chat(store, 's1')?.lastSequence).toBe(0);
    expect(reads('s1')).toBe(2);
  });
});

describe('opening a session in the middle of a reply', () => {
  for (const [situation, open] of [
    ['from a link', () => pi.attach('/repo', 'live')],
    ['from a link that does not name the folder', async () => {
      const store = pi.newStore();
      await store.start({ sessionId: 'live' });
      expect(pi.requests).not.toContain('listSessions:/alpha');
      expect(reads('live')).toBe(1);
      return store;
    }],
    ['from a link while another folder is active', () => pi.attach('/alpha', 'live')],
    ['from another folder', async () => {
      const store = await pi.attach('/alpha', 'other');
      await store.select('live', '/repo');
      return store;
    }],
  ] as const) {
    test(`${situation} shows the reply as still being written`, async () => {
      pi.projects = [{ directory: '/alpha' }, { directory: '/repo' }];
      pi.add('other', { directory: '/alpha' });
      pi.add('live', {
        lifecycle: 'busy', messages: [user('u1'), { id: 'a1', role: 'assistant', parentId: 'u1', text: 'word1' }],
      });
      const store = await open();
      const expectStreaming = () => {
        expect(store.getState().selectedSessionId).toBe('live');
        const reply = chat(store, 'live')!.messages.get('a1')!;
        expect([chat(store, 'live')!.lifecycle, reply.streaming, chat(store, 'live')!.streamingMessages.has('a1')])
          .toEqual(['busy', true, true]);
        // The chat shows "Worked for" and the footer once these are set.
        const info = piMessageToRecord({ ...reply, parts: [] } as never, 'live').info as { time?: { completed?: number }; finish?: string };
        expect([info.time?.completed, info.finish]).toEqual([undefined, undefined]);
      };
      expectStreaming();
      await pi.emitSnapshot('live');
      await pi.emit('assistant.message.delta', 'live', { messageId: 'a1', contentIndex: 0, delta: ' word2', partId: 'a1:text' });
      expectStreaming();
    });
  }
});
