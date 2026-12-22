import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import type { PiSessionStore } from '@/apps/pi-session-store';
import { FakeClock } from '@/lib/pi/__tests__/fake-clock';
import { PiRequestError, PiSendUnconfirmedError } from '@/lib/pi/client';
import { FakePi, settle } from '@/sync/__tests__/fake-pi';

let pi: FakePi;
let clock: FakeClock;
beforeEach(() => { pi = new FakePi(); clock = new FakeClock(); });
afterEach(() => { clock.uninstall(); pi.dispose(); });

/** The mark, its time and the last activity, and the mark in the focused folder's list. */
const shown = (store: PiSessionStore, id = 's1') => {
  const row = store.getState().catalog.byId.get(id);
  const item = store.getState().sessions.find((listed) => listed.session.id === id);
  return [row?.archived, row?.archivedAt, row?.updatedAt, item?.session.archived ?? false];
};
const failure = (action: Promise<unknown>) => action.then(() => undefined, (error: Error) => error.message);
const aNumber = (expect as unknown as { any(type: unknown): unknown }).any(Number);
const archivedAt40 = { archived: true, timeArchived: 40, updatedAt: 2 };
const lists = () => pi.requests.filter((request) => request.startsWith('listSessions'));

describe('archiving', () => {
  for (const [change, archived, before, after] of [
    ['archiving', true, { updatedAt: 2 }, [true, aNumber, 2, true]],
    ['unarchiving', false, archivedAt40, [false, undefined, 2, false]],
  ] as const) {
    test(`${change} shows at once, keeps the last activity, and is undone when it fails`, async () => {
      pi.add('s1', before);
      const store = await pi.attach('/repo', 's1');
      const original = shown(store);
      const write = pi.hold('archiveSession');
      const saving = failure(store.archive('s1', archived));
      expect(shown(store)).toEqual([...after]);
      await write.fail(new Error('offline'));
      expect(await saving).toBe('offline');
      expect(shown(store)).toEqual(original);

      await store.archive('s1', archived);
      expect(shown(store)).toEqual([...after]);
      expect(store.isDeleted('s1')).toBe(false);
    });
  }

  test('a late failure does not undo a newer change', async () => {
    pi.add('s1');
    const store = await pi.attach('/repo', 's1');
    const first = pi.hold('archiveSession');
    const archiving = failure(store.archive('s1', true));
    await store.archive('s1', false);
    await first.fail(new Error('late'));
    expect(await archiving).toBe('late');
    expect(shown(store)[0]).toBe(false);
  });

  test('archiving and deleting go to the folder the session is in unless told another', async () => {
    pi.add('s1', { directory: '/other' });
    pi.add('s2', { directory: '/other' });
    const store = await pi.attach('/repo');
    await store.refreshDirectoryCatalog('/other');
    await store.archive('s1', true);
    await store.archive('s2', true, '/explicit');
    await store.remove('s1');
    await store.remove('s2', '/explicit');
    for (const request of ['archiveSession', 'deleteSession']) {
      expect(pi.inputs.get(request)!.map(([, scope]) => scope)).toMatchObject([{ directory: '/other' }, { directory: '/explicit' }]);
    }
  });
});

describe('sending to an archived session', () => {
  for (const [request, send] of [
    ['sendPrompt', (store: PiSessionStore) => store.prompt('s1', 'hello', 'prompt')],
    ['runBash', (store: PiSessionStore) => store.runBash('s1', 'ls')],
  ] as const) {
    test(`${request} takes it out of the archive at once, unless the server refuses`, async () => {
      const session = pi.add('s1', archivedAt40);
      const store = await pi.attach('/repo', 's1');
      const refusal = pi.hold(request);
      const refused = failure(send(store));
      await settle();
      expect(shown(store)).toMatchObject([false, undefined, aNumber, false]);
      await refusal.fail(new PiRequestError('INVALID_ARGUMENT', 'bad', 400));
      expect(await refused).toBe('bad');
      expect(shown(store)).toMatchObject([true, 40, aNumber, true]);

      session.archived = false;
      await send(store);
      expect(shown(store)[0]).toBe(false);
      expect(lists()).toEqual([]);
    });
  }

  test('a send with no answer asks the server whether it is still archived', async () => {
    pi.add('s1', archivedAt40);
    const store = await pi.attach('/repo', 's1');
    pi.fail('sendPrompt', new PiSendUnconfirmedError('DAEMON_TIMEOUT', 'timed out'));
    expect(await failure(store.prompt('s1', 'hello', 'prompt'))).toBe('timed out');
    await settle();
    expect(shown(store).slice(0, 2)).toEqual([true, 40]);
    expect(lists()).toEqual(['listSessions:/repo']);
  });
});

describe('changes made on another device', () => {
  const userMessage = { messageId: 'm1', role: 'user', startedAt: 1 };
  const command = { bash: { id: 'b1', command: 'ls', status: 'running' } };

  // Each row: what the server holds after the change, the two events, and how often the folder is listed again.
  for (const [situation, before, after, events, times] of [
    ['a prompt and a command to archived ones', true, false,
      [['assistant.message.start', userMessage], ['session.bash', command]], 1],
    ['the same to ones that are not archived', false, false,
      [['assistant.message.start', userMessage], ['session.bash', command]], 0],
    ['a reply in archived ones', true, true,
      [['assistant.message.start', { ...userMessage, role: 'assistant' }], ['assistant.message.start', { ...userMessage, role: 'assistant' }]], 0],
    ['both archived', false, true, [['session.archive', { archived: true }], ['session.archive', { archived: true }]], 1],
    ['both unarchived', true, false, [['session.archive', { archived: false }], ['session.archive', { archived: false }]], 1],
    ['an archive shown already', true, true, [['session.archive', { archived: true }], ['session.archive', { archived: true }]], 0],
  ] as const) {
    test(`${situation}: the folder is listed ${times === 0 ? 'no more' : 'once more'}`, async () => {
      const sessions = [pi.add('s1', { archived: before }), pi.add('s2', { archived: before })];
      const store = await pi.attach('/repo', 's1');
      clock.now = Date.now();
      clock.install();
      for (const [index, session] of sessions.entries()) {
        session.archived = after;
        await pi.emit(events[index][0], session.id, events[index][1]);
      }
      await clock.advance(10_000);
      expect([shown(store, 's1')[0], shown(store, 's2')[0]]).toEqual([after, after]);
      expect(lists()).toHaveLength(times);
    });
  }

  test('an archive change for a session unknown here adds nothing', async () => {
    pi.add('s1');
    const store = await pi.attach('/repo', 's1');
    const before = store.getState();
    await pi.emit('session.archive', 'elsewhere', { archived: true });
    expect(store.getState().catalog).toBe(before.catalog);
    expect(store.getState().reducer.bySession).toBe(before.reducer.bySession);
  });
});
