import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import type { PiSessionStore } from '@/apps/pi-session-store';
import { PiRequestError } from '@/lib/pi/client';
import {
  applyDirectoryListToCatalog,
  applyPendingInputListToCatalog,
  applyPendingInputObservation,
  initialCatalog,
  selectSessionsNeedingInput,
  sessionsNeedingInputEqual,
} from '@/sync/pi-session-catalog';

import { FakePi } from './__tests__/fake-pi';

// Which sessions need the user's input. A row's `pendingInput` is a summary,
// `null` for "the daemon says nothing is pending", or `undefined` for unknown.

let pi: FakePi;
beforeEach(() => { pi = new FakePi(); });
afterEach(() => pi.dispose());

const asks = (since: number) => ({ count: 1, kind: 'input' as const, since });
const malformed = { count: 0, kind: 'input', since: 60 };

const pendingOf = (store: PiSessionStore, id: string) => store.getState().catalog.byId.get(id)?.pendingInput;

/** A store attached to `/repo`, where session `open` is open. */
const attach = async (): Promise<PiSessionStore> => {
  pi.add('open');
  return pi.attach('/repo', 'open');
};


describe('what a session reports', () => {
  // `pending` undefined means the daemon left the field out, as older ones do.
  const sources: Record<string, (store: PiSessionStore, pending: unknown, sequence: number) => Promise<unknown>> = {
    'an event': (_store, pending, sequence) => pi.emit('session.input', 's1', { pending }, { sequence }),
    'a snapshot': (_store, pending, sequence) => pi.emit('session.snapshot', 's1', {
      snapshot: {
        sessionId: 's1', directory: '/repo', lastSequence: sequence, isStreaming: false, lifecycle: 'idle',
        queue: { steering: 0, followUp: 0 },
        ...(pending === undefined ? {} : { inputState: { pending } }),
      },
    }, { sequence }),
    'the session itself': (store, pending, sequence) => {
      const session = pi.sessions.get('s1')!;
      session.lastSequence = sequence;
      session.detail = pending === undefined ? {} : { inputState: { pending } };
      return store.ensureHydrated('s1');
    },
    'its list row': (store, pending, sequence) => {
      pi.sessions.get('s1')!.row = pending === undefined ? {} : { inputState: { pending, sequence } };
      return store.refreshDirectoryCatalog('/repo');
    },
  };

  for (const [source, report] of Object.entries(sources)) {
    for (const [situation, pending, sequence, shown] of [
      ['newer', asks(60), 12, asks(60)],
      ['newer and empty', null, 12, null],
      ['older', asks(60), 8, asks(50)],
      ['malformed', malformed, 12, asks(50)],
      ['missing', undefined, 12, asks(50)],
    ] as const) {
      test(`${source} that is ${situation} leaves ${JSON.stringify(shown)}`, async () => {
        pi.add('s1');
        const store = await attach();
        await pi.emit('session.input', 's1', { pending: asks(50) }, { sequence: 10 });
        await report(store, pending, sequence);
        expect(pendingOf(store, 's1')).toEqual(shown);
      });
    }
  }

  test('an event for a session never listed here shows it, unless nothing is pending', async () => {
    const store = await attach();
    pi.add('asking', { directory: '/elsewhere' });
    for (const [id, pending] of [['quiet', null], ['broken', malformed], ['asking', asks(50)]] as const) {
      await pi.emit('session.input', id, { pending }, { directory: '/elsewhere' });
    }
    const { catalog } = store.getState();
    expect([...catalog.byId.keys()]).toEqual(['open', 'asking']);
    expect(catalog.byId.get('asking')).toMatchObject({ directory: '/elsewhere', lifecycle: 'idle', pendingInput: asks(50) });
  });

  test('a deleted session no longer needs input', async () => {
    pi.add('s1');
    const store = await attach();
    await pi.emit('session.input', 's1', { pending: asks(50) }, { sequence: 10 });
    await store.remove('s1');
    expect(selectSessionsNeedingInput(store.getState().catalog)).toEqual([]);
  });
});

describe('the global list', () => {
  test('is read when connecting, and sets, adds and clears rows', async () => {
    pi.pendingInput = [{ sessionId: 'open', directory: '/repo', pending: asks(50) }];
    const store = await attach();
    expect(pendingOf(store, 'open')).toEqual(asks(50));
    pi.add('new', { directory: '/other' });
    pi.pendingInput = [{ sessionId: 'new', directory: '/other', pending: asks(60) }];
    await pi.reconnect();
    expect(pendingOf(store, 'open')).toBeNull();
    expect(store.getState().catalog.byId.get('new')).toMatchObject({ directory: '/other', pendingInput: asks(60) });
  });

  test('does not undo an event that arrived while it was read', async () => {
    const store = await attach();
    const answer = pi.hold('listPendingInput');
    await pi.reconnect();
    await pi.emit('session.input', 'open', { pending: asks(50) });
    await answer.release();
    expect(pendingOf(store, 'open')).toEqual(asks(50));
  });

  test('that fails changes nothing and is asked for again next time', async () => {
    const store = await attach();
    await pi.emit('session.input', 'open', { pending: asks(50) });
    pi.requests = [];
    pi.fail('listPendingInput', new PiRequestError('DAEMON_UNAVAILABLE', 'daemon down', 503));
    await pi.reconnect();
    expect(pendingOf(store, 'open')).toEqual(asks(50));
    pi.recover('listPendingInput');
    await pi.reconnect();
    expect(pi.requests.filter((request) => request === 'listPendingInput')).toHaveLength(2);
    expect(pendingOf(store, 'open')).toBeNull();
  });

  test('that the server does not have is not asked for again until the daemon restarts', async () => {
    const listed = () => pi.requests.filter((request) => request === 'listPendingInput').length;
    const store = await attach();
    pi.fail('listPendingInput', new PiRequestError('DAEMON_REQUEST_FAILED', 'not found', 404));
    await pi.reconnect();
    await pi.reconnect();
    expect(listed()).toBe(1);
    // The restarted daemon may be a newer version that has it.
    pi.recover('listPendingInput');
    pi.pendingInput = [{ sessionId: 'open', directory: '/repo', pending: asks(70) }];
    await pi.restart('open');
    expect(pendingOf(store, 'open')).toEqual(asks(70));
  });

  test('wanted several times while it is read is read once more', async () => {
    const store = await attach();
    const answer = pi.hold('listPendingInput');
    for (let time = 0; time < 3; time += 1) await pi.reconnect();
    const listed = () => pi.requests.filter((request) => request === 'listPendingInput').length;
    expect(listed()).toBe(1);
    pi.pendingInput = [{ sessionId: 'open', directory: '/repo', pending: asks(80) }];
    await answer.release();
    expect(listed()).toBe(2);
    expect(pendingOf(store, 'open')).toEqual(asks(80));
  });

  test('a daemon restart makes every row unknown until the new one reports, whatever its sequence', async () => {
    const store = await attach();
    await pi.emit('session.input', 'open', { pending: asks(50) }, { sequence: 10 });
    const late = pi.hold('listPendingInput');
    await pi.reconnect();
    pi.fail('listPendingInput', new PiRequestError('DAEMON_UNAVAILABLE', 'starting', 503));
    await pi.restart('open');
    expect(pendingOf(store, 'open')).toBeUndefined();
    await pi.emit('session.input', 'open', { pending: asks(60) }, { sequence: 2 });
    // The old daemon's answer no longer means anything.
    await late.release();
    expect(pendingOf(store, 'open')).toEqual(asks(60));
  });

  const listed = applyPendingInputObservation(initialCatalog(), 's1', '/repo', asks(50), 5);
  for (const [situation, response] of [
    ['incomplete, because one daemon did not answer', { sessions: [], sequence: 10, streamEpoch: 'epoch-1', incomplete: true }],
    ['from another epoch', { sessions: [], sequence: 10, streamEpoch: 'epoch-2' }],
    ['without an epoch', { sessions: [], sequence: 10 }],
    ['malformed for that session', {
      sessions: [{ sessionId: 's1', directory: '/repo', pending: malformed }], sequence: 10, streamEpoch: 'epoch-1',
    }],
  ] as const) {
    test(`does not clear a row when it is ${situation}`, () => {
      expect(applyPendingInputListToCatalog(listed, response as never, { streamEpoch: 'epoch-1' })).toBe(listed);
    });
  }

  test('leaves a row it does not name unknown when nothing was known', () => {
    const state = applyDirectoryListToCatalog(initialCatalog(), '/repo', [
      { session: { id: 's1', directory: '/repo', title: 's1', createdAt: 1, updatedAt: 1 }, updatedAt: 1 },
    ], 10);
    expect(applyPendingInputListToCatalog(state, { sessions: [], sequence: 10 })).toBe(state);
  });
});

test('sessions needing input come oldest question first, and compare by value', () => {
  let state = initialCatalog();
  for (const since of [60, 50]) state = applyPendingInputObservation(state, `s${since}`, '/repo', asks(since), 1);
  state = applyPendingInputObservation(state, 's60', '/repo', asks(60), 2);
  const selected = selectSessionsNeedingInput(state);
  expect(selected).toEqual([
    { sessionId: 's50', directory: '/repo', pending: asks(50) },
    { sessionId: 's60', directory: '/repo', pending: asks(60) },
  ]);
  // Repeating what a row already says keeps it, so nothing renders again.
  expect(applyPendingInputObservation(state, 's50', '/repo', asks(50), 3)).toBe(state);
  expect(sessionsNeedingInputEqual(selected, structuredClone(selected))).toBe(true);
  expect(sessionsNeedingInputEqual(selected, [selected[0], { ...selected[1], pending: asks(61) }])).toBe(false);
  expect(sessionsNeedingInputEqual(selected, [selected[0]])).toBe(false);
});
