import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import type { PiSessionStore } from '@/apps/pi-session-store';
import { PiRequestError } from '@/lib/pi/client';
import { FakePi, settle, type FakeMessage } from '@/sync/__tests__/fake-pi';

let pi: FakePi;
beforeEach(() => { pi = new FakePi(); });
afterEach(() => pi.dispose());

const user = (id: string): FakeMessage => ({ id, role: 'user', text: id });
const missing = () => new PiRequestError('INVALID_SESSION', 'missing', 404);
const selected = (store: PiSessionStore) => store.getState().selectedSessionId;
const listed = (store: PiSessionStore) => store.getState().sessions.map((item) => item.session.id);

/** Every place a session can still show up in. */
const tracesOf = (store: PiSessionStore, id: string): string[] => {
  const { catalog, reducer, sessions, hydratedSessionIds, sessionLoadErrorById } = store.getState();
  return Object.entries({
    row: catalog.byId.has(id) || [...catalog.byDirectory.values()].some((ids) => ids.includes(id)),
    chat: reducer.bySession.has(id),
    list: sessions.some((item) => item.session.id === id),
    hydrated: hydratedSessionIds.has(id),
    error: sessionLoadErrorById.has(id),
    selection: selected(store) === id,
  }).filter(([, held]) => held).map(([place]) => place);
};

/** Another client deletes the session. */
const deleteElsewhere = (id: string, fields: Record<string, unknown> = {}) => {
  pi.sessions.delete(id);
  return pi.emit('session.deleted', id, {}, fields);
};

describe('a deleted session', () => {
  test('is gone here before any event, and on other clients through it, whatever is replayed later', async () => {
    pi.add('s1');
    pi.add('s2');
    const here = await pi.attach('/repo', 's1');
    const elsewhere = await pi.attach('/repo', 's1');
    await pi.emit('session.lifecycle', 's1', { state: 'busy' });

    await here.remove('s1');
    expect(tracesOf(here, 's1')).toEqual([]);
    expect(selected(here)).toBe('s2');
    expect(tracesOf(elsewhere, 's1')).not.toEqual([]);

    await deleteElsewhere('s1', { sequence: 5 });
    await deleteElsewhere('s1', { sequence: 5 });
    await deleteElsewhere('s1', { sequence: 6 });
    await pi.emit('session.lifecycle', 's1', { state: 'busy' }, { sequence: 4 });
    await pi.emit('assistant.message.start', 's1', { messageId: 'm1', role: 'user', startedAt: 1 }, { sequence: 5 });
    await pi.reconnect();
    expect(pi.streams.at(-1)!.url.searchParams.get('fromSequence')).toBe('5');
    for (const store of [here, elsewhere]) {
      expect(tracesOf(store, 's1')).toEqual([]);
      expect(store.isDeleted('s1')).toBe(true);
      expect(store.deletedSessionCountForTests()).toBe(1);
      expect(selected(store)).toBe('s2');
    }
  });

  for (const [deleted, kept, next] of [
    ['open', { id: 'other' }, 'other'],
    ['other', { id: 'open' }, 'open'],
    ['open', { id: 'old', archived: true }, null],
  ] as const) {
    test(`"${deleted}" leaves ${next ? `"${next}" selected` : 'nothing selected when only archived ones remain'}`, async () => {
      pi.add(deleted);
      pi.add(kept.id, kept);
      const store = await pi.attach('/repo', 'open');
      await deleteElsewhere(deleted);
      expect(selected(store)).toBe(next);
      expect(listed(store)).toEqual([kept.id]);
    });
  }

  for (const [answer, ask] of [
    ['getSession', (store: PiSessionStore) => store.ensureHydrated('s1')],
    ['getSessionMessages', async (store: PiSessionStore) => {
      await store.ensureHydrated('s1');
      expect(await store.loadOlderMessages('s1')).toBe(false);
    }],
  ] as const) {
    test(`is not brought back by a late ${answer} answer, nor asked for again`, async () => {
      pi.add('open');
      pi.add('s1', { messages: [user('new')], older: [user('old')] });
      const store = await pi.attach('/repo', 'open');
      const late = pi.hold(answer);
      const asking = ask(store);
      await settle();
      await deleteElsewhere('s1');
      pi.requests = [];
      await late.release();
      await asking;
      await store.ensureHydrated('s1');
      expect(tracesOf(store, 's1')).toEqual([]);
      expect(pi.requests).toEqual([]);
    });
  }

  test('cannot be selected again by a view that still shows it (#305)', async () => {
    pi.add('s1');
    pi.add('s2');
    const store = await pi.attach('/repo', 's1');
    await deleteElsewhere('s1');
    await settle();
    let emits = 0;
    store.subscribe(() => { emits += 1; });
    await store.select('s1', '/repo');
    await store.select('s1');
    expect(selected(store)).toBe('s2');
    // An emit here would make the chat and the sidebar swap selections forever.
    expect(emits).toBe(0);
  });

  test('stays deleted when the connection is rebuilt from a listing that still has it', async () => {
    pi.add('deleted');
    pi.add('active');
    const store = await pi.attach('/repo', 'active');
    await pi.emit('session.deleted', 'deleted', {});
    pi.unavailable = 'DAEMON_UNAVAILABLE';
    await pi.closeStreams();
    pi.unavailable = null;
    await store.open('/repo', 'active');
    expect(store.getState().connection).toBe('ready');
    expect(tracesOf(store, 'deleted')).toEqual([]);
    expect(listed(store)).toEqual(['active']);
  });

  test('stays when the server refused to delete it', async () => {
    pi.add('s1');
    const store = await pi.attach('/repo', 's1');
    pi.fail('deleteSession', new Error('daemon unavailable'));
    await expect(store.remove('s1')).rejects.toThrow('daemon unavailable');
    expect(store.isDeleted('s1')).toBe(false);
    expect(tracesOf(store, 's1')).toEqual(['row', 'chat', 'list', 'hydrated', 'selection']);
  });

  test('noticed only by its absence is remembered once, and the memory is bounded', async () => {
    pi.add('s1');
    const store = await pi.attach('/repo', 's1');
    const listing = pi.hold('listSessions');
    const refresh = store.refreshDirectoryCatalog('/repo');
    expect(store.commitMissedDeletion('s1', '/repo')).toBe(true);
    expect(store.commitMissedDeletion('s1', '/repo')).toBe(false);
    expect(store.deletedSessionCountForTests()).toBe(1);
    await listing.release();
    await refresh;
    expect(tracesOf(store, 's1')).toEqual([]);

    for (let index = 0; index < 4_096; index += 1) store.commitMissedDeletion(`gone-${index}`, '/repo');
    expect(store.deletedSessionCountForTests()).toBe(4_096);
    expect(store.isDeleted('s1')).toBe(false);
    expect(store.isDeleted('gone-4095')).toBe(true);
  });
});

describe('asking for a session that no longer exists', () => {
  for (const [how, go] of [
    ['opening the first folder', (store: PiSessionStore) => store.open('/repo', 'missing')],
    ['moving to its folder', (store: PiSessionStore) => store.focusProject('/repo', 'missing')],
  ] as const) {
    for (const archived of [false, true]) {
      test(`by ${how} ${archived ? 'does not open an archived one instead' : 'opens an active one'}`, async () => {
        pi.add('other', { archived });
        const store = how === 'moving to its folder' ? await pi.attach('/elsewhere') : pi.newStore();
        await go(store);
        await settle();
        expect(selected(store)).toBe(archived ? null : 'other');
        expect(store.isDeleted('missing')).toBe(true);
        expect(tracesOf(store, 'missing')).toEqual([]);
        expect(listed(store)).toEqual(['other']);
        expect(store.getState()).toMatchObject({ connection: 'ready', focusPending: false });
        expect(pi.requests.filter((request) => request.startsWith('getSession'))).toEqual(
          archived ? ['getSession:missing'] : ['getSession:missing', 'getSession:other'],
        );
      });
    }
  }

  test('does not ask for one already known to be deleted', async () => {
    pi.add('active');
    pi.add('deleted');
    pi.add('open', { directory: '/elsewhere' });
    const store = await pi.attach('/elsewhere', 'open');
    await pi.emit('session.deleted', 'deleted', {});
    await store.focusProject('/repo', 'deleted');
    expect(selected(store)).toBe('active');
    expect(listed(store)).toEqual(['active']);
    expect(pi.requests).not.toContain('getSession:deleted');
  });

  test('a lookup that only failed for now keeps the choice and says why', async () => {
    pi.add('active');
    pi.fail('getSession:leased', new PiRequestError('SESSION_IN_USE', 'in use', 409));
    const store = await pi.attach('/elsewhere');
    await store.focusProject('/repo', 'leased');
    expect(store.isDeleted('leased')).toBe(false);
    expect(selected(store)).toBe('leased');
    expect(store.getState().sessionLoadErrorById.get('leased')?.code).toBe('SESSION_IN_USE');
  });

  test('a stale focusProject lookup cannot delete a session after focus moves', async () => {
    pi.add('b', { directory: '/repo-b' });
    pi.add('c', { directory: '/repo-c' });
    const store = await pi.attach('/elsewhere');
    const lookup = pi.hold('getSession:missing');
    const stale = store.focusProject('/repo-b', 'missing');
    await settle();
    await store.focusProject('/repo-c');
    await lookup.fail(missing());
    await stale;
    expect(store.isDeleted('missing')).toBe(false);
    expect(store.getState()).toMatchObject({ directory: '/repo-c', selectedSessionId: 'c' });
  });

  test('a lookup from before a server switch changes nothing', async () => {
    pi.add('active');
    const store = pi.newStore();
    const lookup = pi.hold('getSession:missing');
    const opening = store.open('/repo', 'missing');
    await settle();
    store.clear();
    await lookup.fail(missing());
    await opening;
    expect(store.isDeleted('missing')).toBe(false);
    expect(store.getState()).toMatchObject({ selectedSessionId: null, sessions: [], connection: 'ready' });
  });

  /**
   * Opens a sandboxed project's session, whose transcript is read once more
   * after the stream opens; events wait until that read is answered.
   */
  const openWhileEventsWait = async () => {
    pi.boxes.set('/repo', { stream: 'box', epoch: 'box-1', sequence: 0 });
    pi.add('first');
    const store = pi.newStore();
    const opening = store.open('/repo', 'first');
    const read = pi.hold('getSession:first');
    await settle();
    expect(pi.streams).toHaveLength(1);
    return { store, read, opening };
  };

  test('bootstrap INVALID_SESSION replays buffered live events for survivors in order', async () => {
    pi.add('alive');
    const { store, read, opening } = await openWhileEventsWait();
    await pi.emit('session.lifecycle', 'alive', { state: 'busy' });
    await pi.emit('session.lifecycle', 'first', { state: 'busy' });
    await read.fail(missing());
    await opening;
    await settle();
    expect(tracesOf(store, 'first')).toEqual([]);
    expect(store.isDeleted('first')).toBe(true);
    expect(selected(store)).toBe('alive');
    expect(store.getState().hydratedSessionIds.has('alive')).toBe(true);
    expect(store.getState().reducer.bySession.get('alive')?.lifecycle).toBe('busy');
    expect(store.getState().catalog.byId.get('alive')?.lifecycle).toBe('busy');
  });

  test('a deletion from before a daemon restart does not remove what the new daemon reports', async () => {
    pi.add('kept', { directory: '/repo-b' });
    const { store, read, opening } = await openWhileEventsWait();
    await pi.emit('session.deleted', 'kept', {});
    await pi.restart('kept');
    await read.release();
    await opening;
    expect(store.isDeleted('kept')).toBe(false);
    expect(tracesOf(store, 'kept')).toContain('chat');
  });
});
