import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import type { PiSessionStore } from '@/apps/pi-session-store';
import { resolveQueuedAutoSendReadiness } from '@/hooks/useQueuedMessageAutoSend';
import type { PiSessionListLiveStatus } from '@/lib/pi/protocol';
import { useSessionActivityTimingStore } from '@/sync/session-activity-timing';

import { FakePi, settle } from './__tests__/fake-pi';

// A list row may carry `live`: the session's lifecycle and the daemon sequence
// it was read at. Without it the lifecycle is unknown, which is not idle.

let pi: FakePi;
beforeEach(() => { pi = new FakePi(); });
afterEach(() => pi.dispose());

const rowOf = (store: PiSessionStore, id: string) => store.getState().catalog.byId.get(id);

/** A store attached to `/repo`, where `open` is open; `/other` holds `s1`. */
const attach = async (live?: PiSessionListLiveStatus): Promise<PiSessionStore> => {
  pi.add('open');
  pi.add('s1', { directory: '/other', row: live ? { live } : {} });
  return pi.attach('/repo', 'open');
};

describe('live status in a listing', () => {
  test('shows an unopened session as running since the server started it', async () => {
    const now = Date.now();
    const store = await attach({ lifecycle: 'busy', sequence: 7, runStartedAt: now - 30_000, serverNow: now });
    await store.refreshDirectoryCatalog('/other');
    expect(rowOf(store, 's1')).toMatchObject({ lifecycle: 'busy' });
    const startedAt = useSessionActivityTimingStore.getState().startedAt.get('s1')!;
    expect(Math.abs(startedAt - (now - 30_000))).toBeLessThan(2_000);
  });

  test('of the first folder shows a retry, and repeating it keeps the row', async () => {
    const retry = { attempt: 2, next: 50, message: 'rate limited' };
    const listed = pi.add('cold', { row: { live: { lifecycle: 'retry', sequence: 2, retry } } });
    const store = await attach();
    const row = rowOf(store, 'cold');
    expect(row).toMatchObject({ lifecycle: 'retry', retry });
    listed.row = { live: { lifecycle: 'retry', sequence: 6, retry } };
    await store.refreshDirectoryCatalog('/repo');
    expect(rowOf(store, 'cold')).toBe(row);
  });

  for (const [situation, live, shown] of [
    ['newer', { lifecycle: 'idle', sequence: 12 }, 'idle'],
    ['older', { lifecycle: 'idle', sequence: 3 }, 'busy'],
    ['missing, as from an older server', undefined, 'busy'],
  ] as const) {
    test(`that is ${situation} leaves a running row ${shown}`, async () => {
      const store = await attach(live);
      await pi.emit('session.lifecycle', 's1', { state: 'busy' }, { sequence: 5 });
      await store.refreshDirectoryCatalog('/other');
      expect(rowOf(store, 's1')?.lifecycle).toBe(shown);
    });
  }

  test('read before a turn ended does not show it running again', async () => {
    const store = await attach({ lifecycle: 'busy', sequence: 6 });
    const answer = pi.hold('listSessions:/other');
    const listed = store.refreshDirectoryCatalog('/other');
    await settle();
    await pi.emit('session.lifecycle', 's1', { state: 'busy' }, { sequence: 5 });
    await pi.emit('session.lifecycle', 's1', { state: 'idle' }, { sequence: 9 });
    await answer.release();
    await listed;
    expect(rowOf(store, 's1')?.lifecycle).toBe('idle');
  });

  for (const situation of ['before', 'after'] as const) {
    test(`stays running when reply text arrives ${situation} it, until the turn ends`, async () => {
      const store = await attach({ lifecycle: 'busy', sequence: 6 });
      const text = () => pi.emit(
        'assistant.message.delta', 's1', { messageId: 'a1', contentIndex: 0, delta: 'more', partId: 'a1:text:0' }, { sequence: 9 },
      );
      if (situation === 'before') await text();
      await store.refreshDirectoryCatalog('/other');
      if (situation === 'after') await text();
      expect(rowOf(store, 's1')?.lifecycle).toBe('busy');
      await pi.emit('session.lifecycle', 's1', { state: 'idle' }, { sequence: 10 });
      expect(rowOf(store, 's1')?.lifecycle).toBe('idle');
    });
  }

  test('from a daemon that names no epoch cannot be ordered, so it is ignored', async () => {
    pi.epoch = undefined;
    pi.add('s1', { directory: '/other', row: { live: { lifecycle: 'busy', sequence: 4 } } });
    const store = pi.newStore();
    await store.connectWithoutProject();
    await settle();
    await store.refreshDirectoryCatalog('/other');
    expect(rowOf(store, 's1')?.lifecycle).toBe('idle');
  });

  test('of an idle session does not release a queued message, but a running one holds it', async () => {
    const store = await attach({ lifecycle: 'idle', sequence: 3 });
    pi.add('working', { directory: '/other', row: { live: { lifecycle: 'busy', sequence: 3 } } });
    await store.refreshDirectoryCatalog('/other');
    const readiness = (sessionId: string) => resolveQueuedAutoSendReadiness(
      store.getState(),
      { runtimeKey: 'test', sessionId, directory: '/other' },
    );
    expect(readiness('s1')).toBe('unknown');
    expect(readiness('working')).toBe('busy');
  });

  for (const [situation, open] of [
    ['no folder', (store: PiSessionStore) => store.connectWithoutProject()],
    ['an empty folder', (store: PiSessionStore) => store.start({ directory: '/empty' })],
  ] as const) {
    test(`counts with ${situation} open, because events still arrive to settle it`, async () => {
      pi.add('s1', { directory: '/other', row: { live: { lifecycle: 'busy', sequence: 4 } } });
      const store = pi.newStore();
      await open(store);
      await settle();
      await store.refreshDirectoryCatalog('/other');
      expect(rowOf(store, 's1')?.lifecycle).toBe('busy');
      await pi.emit('session.lifecycle', 's1', { state: 'idle' }, { sequence: 9 });
      expect(rowOf(store, 's1')?.lifecycle).toBe('idle');
    });
  }

  test('is ignored without an event stream, because nothing could ever settle it', async () => {
    pi.add('s1', { directory: '/other', row: { live: { lifecycle: 'busy', sequence: 4 } } });
    const store = pi.newStore();
    await store.refreshDirectoryCatalog('/other');
    expect(rowOf(store, 's1')?.lifecycle).toBe('idle');
  });
});

describe('an idle listing after a prompt', () => {
  /** The daemon reports this session, and its transcript, as idle or running at `sequence`. */
  const daemonSays = (lifecycle: 'idle' | 'busy', sequence: number) => {
    Object.assign(pi.sessions.get('s1')!, {
      lifecycle, lastSequence: sequence, row: { live: { lifecycle: 'idle', sequence } },
    });
  };
  const reads = () => pi.requests.filter((request) => request === 'getSession:s1').length;

  /** `s1` was prompted; every event of that turn was missed. */
  const attachPrompted = async () => {
    const store = await attach();
    await store.refreshDirectoryCatalog('/other');
    await store.prompt('s1', 'hi', 'prompt', undefined, { directory: '/other' });
    pi.requests = [];
    return store;
  };

  test('is ignored while the prompt is still being sent', async () => {
    const store = await attach();
    await store.refreshDirectoryCatalog('/other');
    const sending = pi.hold('sendPrompt');
    const sent = store.prompt('s1', 'hi', 'prompt', undefined, { directory: '/other' });
    await settle();
    daemonSays('idle', 5);
    pi.requests = [];
    await store.refreshDirectoryCatalog('/other');
    expect(rowOf(store, 's1')?.lifecycle).toBe('busy');
    expect(reads()).toBe(0);
    await sending.release();
    await sent;
  });

  test('only counts once the session itself, read in its own folder, says idle', async () => {
    const store = await attachPrompted();
    daemonSays('busy', 5);
    await store.refreshDirectoryCatalog('/other');
    await settle();
    expect(reads()).toBe(1);
    expect(pi.inputs.get('getSession')!.at(-1)![1]).toMatchObject({ directory: '/other' });
    expect(rowOf(store, 's1')?.lifecycle).toBe('busy');
    daemonSays('idle', 6);
    await store.refreshDirectoryCatalog('/other');
    await settle();
    expect(reads()).toBe(2);
    expect(rowOf(store, 's1')?.lifecycle).toBe('idle');
    expect(store.getState().reducer.bySession.get('s1')?.lifecycle).toBe('idle');
  });

  test('is confirmed again when the daemon restarts during that read, whose old answer is dropped', async () => {
    const store = await attachPrompted();
    daemonSays('idle', 50);
    const answer = pi.hold('getSession:s1');
    await store.refreshDirectoryCatalog('/other');
    await settle();
    // Recovery reads fail, so only the confirmation can settle the row.
    pi.fail('getSession:s1', new Error('starting'));
    await pi.restart('open');
    pi.recover('getSession:s1');
    daemonSays('idle', 2);
    pi.requests = [];
    await store.refreshDirectoryCatalog('/other');
    expect(reads()).toBe(0);
    expect(rowOf(store, 's1')?.lifecycle).toBe('busy');
    await answer.release();
    expect(reads()).toBe(1);
    expect(store.getState().reducer.lastSequence.get('s1')).toBe(2);
    expect(rowOf(store, 's1')?.lifecycle).toBe('idle');
  });
});
