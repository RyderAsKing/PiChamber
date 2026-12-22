import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import type { PiSessionStore } from '@/apps/pi-session-store';
import { getObservedPiStreamEpoch } from '@/lib/pi/transport';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { FakePi, settle, type FakeBox, type FakeMessage } from '@/sync/__tests__/fake-pi';

// A sandboxed project's sessions run in their own daemon. Its events arrive on
// the same stream, numbered by that daemon and named after its lifetime.

let pi: FakePi;
let box: FakeBox;
beforeEach(() => { pi = new FakePi(); box = { stream: 'box', epoch: 'box-1', sequence: 900 }; });
afterEach(() => pi.dispose());

const user = (id: string): FakeMessage => ({ id, role: 'user', text: id });
const chat = (store: PiSessionStore, id: string) => store.getState().reducer.bySession.get(id);
const rowOf = (store: PiSessionStore, id: string) => store.getState().catalog.byId.get(id);
const position = (store: PiSessionStore, id: string) => chat(store, id)?.lastSequence;
const shown = (store: PiSessionStore, id: string) => [...(chat(store, id)?.messages.keys() ?? [])];
/** The daemon lifetime a send to this session is bound to. */
const daemonOf = (id?: string) => getObservedPiStreamEpoch(getRuntimeKey(), id);
const prompted = (id: string, messageId: string) =>
  pi.emit('assistant.message.start', id, { messageId, role: 'user', text: messageId, startedAt: 1 });

/** `main` is open and at 50; `boxed` belongs to the project's daemon, unless that starts later. */
const attach = async (selected = 'main', started = true) => {
  if (started) pi.boxes.set('/box', box);
  pi.sequence = 50;
  pi.add('main', { messages: [user('m1')], lastSequence: 50 });
  pi.add('boxed', { directory: '/box', messages: [user('b1')], lastSequence: started ? box.sequence : 50 });
  return pi.attach(selected === 'main' ? '/repo' : '/box', selected);
};

describe('a project daemon', () => {
  test('counts its own events, and a reconnect resumes each daemon where it was', async () => {
    const store = await attach();
    await prompted('boxed', 'b2');
    await prompted('main', 'm2');
    await prompted('boxed', 'b3');
    expect([position(store, 'main'), position(store, 'boxed')]).toEqual([51, 902]);
    expect([daemonOf(), daemonOf('main'), daemonOf('boxed')]).toEqual(['epoch-1', 'epoch-1', 'box-1']);

    await pi.reconnect();
    expect(Object.fromEntries(pi.streams.at(-1)!.url.searchParams))
      .toMatchObject({ fromSequence: '51', streamEpoch: 'epoch-1', cursor: 'box:902' });
  });

  test('that restarts resets only its own sessions', async () => {
    const store = await attach();
    await store.ensureHydrated('boxed');
    pi.requests = [];
    Object.assign(box, { epoch: 'box-2', sequence: 1 });
    Object.assign(pi.sessions.get('boxed')!, { messages: [user('fresh')], lastSequence: 0 });
    await pi.emitSnapshot('boxed');
    expect(shown(store, 'boxed')).toEqual(['fresh']);
    expect([position(store, 'main'), position(store, 'boxed')]).toEqual([50, 2]);
    expect([daemonOf(), daemonOf('boxed')]).toEqual(['epoch-1', 'box-2']);
    expect(store.getState().syncReadiness).toBe('ready');
    expect(pi.requests).not.toContain('getSession:main');
    expect(pi.requests).not.toContain('listSessions:/repo');

    // A late event of the lifetime that ended.
    await pi.emit('session.lifecycle', 'boxed', { state: 'busy' }, { sequence: 950, streamEpoch: 'box-1' });
    expect(chat(store, 'boxed')).toMatchObject({ lastSequence: 2, lifecycle: 'idle' });
  });

  test('an answer of another lifetime of it is not used', async () => {
    const store = await attach();
    await pi.emitSnapshot('boxed');
    pi.add('unseen', { directory: '/box' });
    box.epoch = 'box-0';
    await store.ensureHydrated('unseen');
    await store.refreshDirectoryCatalog('/box');
    expect(chat(store, 'unseen')).toBeUndefined();
    expect(store.getState().catalog.listStatusByDirectory.get('/box')).toBe('failed');
    pi.boxes.delete('/box');
    pi.epoch = 'epoch-0';
    pi.sessions.get('boxed')!.messages = [user('stale')];
    await store.reloadSession('boxed');
    expect(daemonOf('boxed')).toBe('box-1');
    expect(shown(store, 'boxed')).not.toContain('stale');
    pi.boxes.set('/box', box);
    box.epoch = 'box-1';
    await store.ensureHydrated('unseen');
    await store.refreshDirectoryCatalog('/box');
    expect(position(store, 'unseen')).toBe(0);
    expect(store.getState().catalog.listStatusByDirectory.get('/box')).toBe('ready');
  });

  test('is told apart in a list that names a daemon per session', async () => {
    const live = { lifecycle: 'busy', sequence: 50 };
    const store = await attach();
    pi.add('older', { directory: '/box', row: { stream: 'main', streamEpoch: 'epoch-1', live } });
    pi.add('ended', { directory: '/box', row: { stream: 'main', streamEpoch: 'epoch-0', live } });
    await store.refreshDirectoryCatalog('/box');
    expect(['older', 'ended'].map((id) => [rowOf(store, id)?.lifecycle, daemonOf(id)]))
      .toEqual([['busy', 'epoch-1'], ['idle', 'epoch-1']]);
  });

  test('is told apart while the first chat is still loading', async () => {
    pi.boxes.set('/box', box);
    pi.add('boxed', { directory: '/box' });
    pi.add('neighbour', { directory: '/box' });
    const store = pi.newStore();
    const opening = store.open('/box', 'boxed');
    const read = pi.hold('getSession:boxed');
    await settle();
    await pi.emitSnapshot('neighbour');
    await read.release();
    await opening;
    expect([position(store, 'boxed'), position(store, 'neighbour')]).toEqual([0, 901]);
    expect([daemonOf(), daemonOf('boxed'), daemonOf('neighbour')]).toEqual(['epoch-1', 'box-1', 'box-1']);
  });
});

describe('a session that changes daemons', () => {
  for (const [direction, before, after] of [
    ['into its project\'s', 'epoch-1', 'box-1'],
    ['back to the main one', 'box-1', 'epoch-1'],
  ] as const) {
    const start = async () => {
      const store = await attach('main', before === 'box-1');
      await store.ensureHydrated('boxed');
      expect(daemonOf('boxed')).toBe(before);
      // The new daemon counts from below the old one's position.
      pi.sessions.get('boxed')!.messages = [user('moved')];
      if (before === 'epoch-1') box.sequence = 3;
      return store;
    };
    const next = () => (after === 'box-1' ? box.sequence : pi.sequence);

    test(`${direction} is read again when that is announced, and nothing else is`, async () => {
      const store = await start();
      pi.requests = [];
      const read = pi.hold('getSession:boxed');
      await pi.move('/box', after === 'box-1' ? box : undefined);
      // Until it is known who runs it, a send must not go to the old daemon.
      expect(daemonOf('boxed')).toBe('epoch-1');
      expect(chat(store, 'boxed')).toBeUndefined();
      expect(store.getState().syncReadiness).toBe('recovering');
      await read.release();
      expect(store.getState().syncReadiness).toBe('ready');
      expect(pi.requests.filter((request) => request !== 'listPendingInput').sort()).toEqual(['getSession:boxed', 'listSessions:/box']);
      expect(shown(store, 'boxed')).toEqual(['moved']);
      expect(shown(store, 'main')).toEqual(['m1']);
      await prompted('boxed', 'after');
      expect(shown(store, 'boxed')).toEqual(['moved', 'after']);
      expect([position(store, 'boxed'), daemonOf('boxed')]).toEqual([next(), after]);
    });

    for (const [notice, notify] of [
      ['its next event', () => pi.emitSnapshot('boxed')],
      ['a reconnect', async (store: PiSessionStore) => {
        await store.select('boxed', '/box');
        await pi.reconnect();
      }],
    ] as const) {
      test(`${direction} unannounced is noticed by ${notice}`, async () => {
        const store = await start();
        if (after === 'box-1') pi.boxes.set('/box', box);
        else pi.boxes.delete('/box');
        pi.sessions.get('boxed')!.lastSequence = next();
        await notify(store);
        await settle();
        expect(shown(store, 'boxed')).toEqual(['moved']);
        expect(position(store, 'boxed')).toBe(next());
        expect(position(store, 'main')).toBe(50);
        expect([daemonOf(), daemonOf('boxed')]).toEqual(['epoch-1', after]);
      });
    }

    test(`${direction} is not put back by an answer the old daemon still gave`, async () => {
      const store = await start();
      const read = pi.hold('getSession:boxed');
      const asking = store.reloadSession('boxed');
      await settle();
      if (after === 'box-1') pi.boxes.set('/box', box);
      else pi.boxes.delete('/box');
      pi.sessions.get('boxed')!.lastSequence = 0;
      await pi.emitSnapshot('boxed');
      await read.release();
      await asking;
      expect([position(store, 'boxed'), daemonOf('boxed')]).toEqual([next(), after]);
    });
  }
});

describe('a session that is not open and changes daemons', () => {
  test('stops working and asking, unless a prompt is on its way, and its folder is listed again', async () => {
    const store = await attach();
    pi.add('sending', { directory: '/box' });
    await store.refreshDirectoryCatalog('/box');
    const alerts: unknown[] = [];
    store.subscribePendingInputTransitions(({ type, sessionId }) => alerts.push([type, sessionId]));
    const pending = { count: 1, kind: 'input', since: 1_000 };
    await pi.emit('session.input', 'boxed', { pending });
    await pi.emit('session.lifecycle', 'boxed', { state: 'busy' });
    const send = pi.hold('sendPrompt');
    const sending = store.prompt('sending', 'hello', 'prompt');
    await settle();
    pi.requests = [];
    const list = pi.hold('listSessions:/box');
    await pi.move('/box');
    expect(['boxed', 'sending'].map((id) => rowOf(store, id)?.lifecycle)).toEqual(['idle', 'busy']);
    expect(alerts).toEqual([['opened', 'boxed'], ['cleared', 'boxed']]);
    expect(pi.requests).toContain('listSessions:/box');
    await list.release();
    await send.release();
    await sending;
  });

  test('means nothing here when it was never listed', async () => {
    const store = await attach();
    pi.sessions.delete('boxed');
    pi.add('unseen', { directory: '/box' });
    const alerts: unknown[] = [];
    store.subscribePendingInputTransitions((alert) => alerts.push(alert));
    pi.requests = [];
    await pi.move('/box');
    expect([alerts, pi.requests]).toEqual([[], []]);
  });
});

describe('a project whose daemon cannot run', () => {
  const stopped = async (selected = 'main') => {
    box.epoch = undefined;
    box.reason = 'NOT_INSTALLED';
    box.sequence = 0;
    const store = await attach(selected);
    await store.ensureHydrated('boxed');
    return store;
  };
  const start = () => Object.assign(box, { epoch: 'box-1', sequence: 4 });

  test('lists its sessions, but nothing it says about running ones is believed', async () => {
    const store = await stopped();
    pi.sessions.get('boxed')!.row = { live: { lifecycle: 'busy', sequence: 9 } };
    expect(await store.refreshDirectoryCatalog('/box')).toEqual({ ok: true });
    expect(store.getState().catalog.byId.get('boxed')?.lifecycle).toBe('idle');
  });

  test('shows history and why, until reading it again finds the daemon', async () => {
    const store = await stopped();
    expect(shown(store, 'boxed')).toEqual(['b1']);
    expect(chat(store, 'boxed')).toMatchObject({ readOnly: { reason: 'NOT_INSTALLED' }, lifecycle: 'idle' });
    await store.reloadSession('boxed');
    expect(chat(store, 'boxed')?.readOnly).toEqual({ reason: 'NOT_INSTALLED' });
    expect(daemonOf('boxed')).toBe('epoch-1');

    start();
    pi.sessions.get('boxed')!.lastSequence = 4;
    await store.reloadSession('boxed');
    expect(chat(store, 'boxed')?.readOnly).toBeUndefined();
    expect([position(store, 'boxed'), daemonOf('boxed')]).toEqual([4, 'box-1']);
  });

  test('takes the first event of the daemon once it runs', async () => {
    const store = await stopped();
    box.epoch = 'box-1';
    box.sequence = 0;
    pi.sessions.get('boxed')!.messages.push(user('b2'));
    await prompted('boxed', 'b2');
    expect(shown(store, 'boxed')).toEqual(['b1', 'b2']);
    expect([position(store, 'boxed'), daemonOf('boxed')]).toEqual([1, 'box-1']);
  });

  test('is read again before a send, which then goes to the daemon that answered', async () => {
    const store = await stopped();
    start();
    pi.requests = [];
    const send = pi.hold('sendPrompt');
    const sending = store.prompt('boxed', 'continue', 'prompt');
    await settle();
    expect(pi.requests[0]).toBe('getSession:boxed');
    expect(pi.requests).toContain('sendPrompt:boxed');
    expect(daemonOf('boxed')).toBe('box-1');
    expect(chat(store, 'boxed')?.readOnly).toBeUndefined();
    await send.release();
    await sending;
  });

  test('stays history through a reconnect', async () => {
    const store = await stopped('boxed');
    await pi.reconnect();
    expect(store.getState().connection).toBe('ready');
    expect(shown(store, 'boxed')).toEqual(['b1']);
    expect([chat(store, 'boxed')?.lifecycle, daemonOf('boxed')]).toEqual(['idle', 'epoch-1']);
  });

  for (const [how, read] of [
    ['a read', (store: PiSessionStore) => store.reloadSession('boxed')],
    ['a reconnect', () => pi.reconnect()],
  ] as const) {
    test(`does not replace what its daemon already sent through ${how}`, async () => {
      const store = await attach('boxed');
      await prompted('boxed', 'live');
      box.epoch = undefined;
      await read(store);
      expect(shown(store, 'boxed')).toEqual(['b1', 'live']);
      expect(position(store, 'boxed')).toBe(901);
    });
  }
});
