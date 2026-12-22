import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import type { PiSessionStore } from '@/apps/pi-session-store';
import { AWAITING_FIRST_PROMPT_LABEL, getSessionDisplayTitle } from '@/lib/chat/sessionTitle';
import { PiRequestError } from '@/lib/pi/client';
import { sessionEvents } from '@/lib/sessionEvents';
import { liveSessionRecordToUiSession } from '@/sync/pi-session-catalog';
import { FakePi, settle, type FakeMessage } from '@/sync/__tests__/fake-pi';

// What the store passes on as it happens: alerts, drafts, links and dialogs.

let pi: FakePi;
beforeEach(() => { pi = new FakePi(); });
afterEach(() => pi.dispose());

const user = (id: string): FakeMessage => ({ id, role: 'user', text: id });
const rowOf = (store: PiSessionStore, id: string) => store.getState().catalog.byId.get(id);
const asks = (since = 1_000, kind = 'input', count = 1) => ({ count, kind, since });
const input = (id: string, pending: unknown, fields: Record<string, unknown> = {}, extra = {}) =>
  pi.emit('session.input', id, { pending, ...extra }, fields);
const reads = (id: string) => pi.requests.filter((request) => request === `getSession:${id}`).length;

describe('a question from a session', () => {
  const opened = (sessionId: string, pending: unknown = asks()) => ({ type: 'opened', sessionId, directory: '/repo', pending });
  const cleared = (sessionId: string) => ({ type: 'cleared', sessionId, directory: '/repo', pending: null });

  const listening = async () => {
    pi.add('open');
    pi.add('s1');
    const store = await pi.attach('/repo', 'open');
    const seen: unknown[] = [];
    const unsubscribe = store.subscribePendingInputTransitions((transition) => seen.push(transition));
    return { store, seen, unsubscribe };
  };

  for (const [situation, act, expected] of [
    ['asked and answered is announced and withdrawn once', async () => {
      await input('s1', asks());
      await input('s1', asks(2_000, 'approval', 3));
      await input('s1', null);
      await input('s1', null);
    }, [opened('s1'), cleared('s1')]],
    ['asked again as it is answered is withdrawn first', async () => {
      await input('s1', asks());
      await Promise.all([input('s1', null), input('s1', asks(2_000, 'approval'))]);
    }, [opened('s1'), cleared('s1'), opened('s1', asks(2_000, 'approval'))]],
    ['asked twice at once is announced once', () =>
      Promise.all([input('s1', asks()), input('s1', asks(2_000))]), [opened('s1')]],
    ['gives the server time to count from, if that is a time', async () => {
      await input('s1', asks(), {}, { serverNow: 1_500 });
      await input('s1', null);
      await input('s1', asks(), {}, { serverNow: 'noon' });
    }, [{ ...opened('s1'), serverNow: 1_500 }, cleared('s1'), opened('s1')]],
    ['of a deleted session is withdrawn', async () => {
      await input('s1', asks());
      await pi.emit('session.deleted', 's1', {});
      await pi.emit('session.deleted', 'open', {});
    }, [opened('s1'), cleared('s1')]],
    ['answered unseen, before a snapshot, is left to the snapshot', async () => {
      await input('s1', asks());
      await pi.emitSnapshot('s1', { inputState: { pending: null } });
    }, [opened('s1')]],
    ['is withdrawn by a daemon restart, and may be asked again', async () => {
      await input('s1', asks());
      await input('open', asks());
      await input('open', null);
      await pi.restart('open');
      await input('s1', asks());
    }, [opened('s1'), opened('open'), cleared('open'), cleared('s1'), opened('s1')]],
  ] as const) {
    test(situation, async () => {
      const { seen } = await listening();
      await act();
      expect(seen).toEqual([...expected]);
      // `toEqual` ignores a key set to undefined.
      expect(seen.map((transition) => 'serverNow' in (transition as object)))
        .toEqual(expected.map((transition) => 'serverNow' in transition));
    });
  }

  for (const [situation, act, withdrawn] of [
    ['its answer', () => input('s1', null), 1],
    ['a daemon restart', () => pi.restart('open'), 1],
    ['an older answer', () => input('s1', null, { sequence: 1 }), 0],
  ] as const) {
    test(`left out of a listing meanwhile is withdrawn ${withdrawn ? 'once ' : 'not '}by ${situation}`, async () => {
      const { store, seen } = await listening();
      pi.sequence = 5;
      await input('s1', asks());
      pi.sessions.delete('s1');
      await store.refreshDirectoryCatalog('/repo');
      expect(rowOf(store, 's1')).toBeUndefined();
      await act();
      if (withdrawn) await input('s1', null);
      expect(seen).toEqual([opened('s1'), ...Array(withdrawn).fill(cleared('s1'))]);
      expect(rowOf(store, 's1')).toBeUndefined();
    });
  }

  test('is not announced after unsubscribing', async () => {
    const { seen, unsubscribe } = await listening();
    unsubscribe();
    await input('s1', asks());
    expect(seen).toEqual([]);
  });
});

describe('a session known only by its question', () => {
  /** Another device's session in a folder this one never listed. */
  const attach = async () => {
    pi.add('open', { directory: '/elsewhere' });
    pi.add('remote', { title: '' });
    return pi.attach('/elsewhere', 'open');
  };
  const label = (store: PiSessionStore) =>
    getSessionDisplayTitle(liveSessionRecordToUiSession(rowOf(store, 'remote')!), 'Untitled session');

  for (const [source, learn] of [
    ['its event', () => input('remote', asks())],
    ['the list of questions', () => {
      pi.pendingInput = [{ sessionId: 'remote', directory: '/repo', pending: asks() }];
      return pi.reconnect();
    }],
  ] as const) {
    test(`from ${source} is read once, to say it awaits its first prompt`, async () => {
      const store = await attach();
      await learn();
      expect(label(store)).toBe(AWAITING_FIRST_PROMPT_LABEL);
      await learn();
      expect(reads('remote')).toBe(1);
      expect(store.getState().selectedSessionId).toBe('open');
    });
  }

  test('is read again at its next event when that failed', async () => {
    const store = await attach();
    pi.fail('getSession:remote', new PiRequestError('DAEMON_UNAVAILABLE'), true);
    await input('remote', asks());
    expect(label(store)).toBe('Untitled session');
    expect(reads('remote')).toBe(1);
    await input('remote', asks(2_000));
    expect(label(store)).toBe(AWAITING_FIRST_PROMPT_LABEL);
  });

  test('is not read when its row already has a title', async () => {
    pi.add('open');
    pi.add('named', { title: 'Deploy pipeline' });
    const store = await pi.attach('/repo', 'open');
    await input('named', asks());
    expect(rowOf(store, 'named')?.pendingInput).toEqual(asks() as never);
    expect(reads('named')).toBe(0);
  });

  test('going back in a chat updates how many messages its row counts', async () => {
    pi.add('s1', { messages: [user('u1'), { id: 'a1', role: 'assistant', text: 'a1' }, user('u2')] });
    const store = await pi.attach('/repo', 's1');
    expect(rowOf(store, 's1')?.messageCount).toBe(3);
    await store.navigate('s1', 'u2');
    expect(rowOf(store, 's1')?.messageCount).toBe(2);
  });
});

describe('a draft session', () => {
  const listen = (store: PiSessionStore) => {
    const heard: Array<string | number> = [];
    const unsubscribe = store.subscribeDraftEvents({
      onEvent: (event) => heard.push(event.sequence),
      onReset: () => heard.push('reset'),
    });
    return { heard, unsubscribe };
  };
  const draft = (sequence: number, name = 'session.lifecycle', payload: Record<string, unknown> = { state: 'busy' }) =>
    pi.emit(name, 'draft', payload, { sequence, draft: true });
  const attach = async () => {
    pi.add('open');
    const store = await pi.attach('/repo', 'open');
    return { store, ...listen(store) };
  };

  test('is heard once by its listeners, shows nowhere, and never moves the stream position', async () => {
    const { store, heard, unsubscribe } = await attach();
    pi.sequence = 10;
    await pi.emit('session.updated', 'open', { title: 'eleven' });
    await draft(40);
    await draft(41, 'session.deleted', {});
    await pi.reconnect();
    expect(pi.streams.at(-1)!.url.searchParams.get('fromSequence')).toBe('11');
    // The replay starts at that position, so it repeats what was heard.
    await draft(40);
    await draft(41, 'session.deleted', {});
    await draft(42);
    expect(heard).toEqual([40, 41, 42]);
    expect(rowOf(store, 'draft')).toBeUndefined();
    expect(store.getState().reducer.lastSequence.has('draft')).toBe(false);
    expect(store.isDeleted('draft')).toBe(false);

    unsubscribe();
    await draft(43);
    expect(heard).toEqual([40, 41, 42]);
  });

  test('is gone after a daemon restart, whose own drafts count from zero', async () => {
    const { heard } = await attach();
    await draft(40);
    await pi.restart('open');
    await draft(2);
    await pi.emit('session.lifecycle', 'draft', { state: 'busy' }, { sequence: 50, draft: true, streamEpoch: 'epoch-1' });
    expect(heard).toEqual([40, 'reset', 2]);
  });

  test('is in doubt after events were lost', async () => {
    const { heard } = await attach();
    await pi.reconnect();
    await pi.emitSnapshot('open');
    expect(heard).toEqual([]);
    await pi.emitSnapshot('open', { resync: true });
    expect(heard).toEqual(['reset']);
  });

  test('is heard while the first chat is still loading', async () => {
    // A sandboxed project's session is read again once the stream is open.
    pi.boxes.set('/repo', { stream: 'box', epoch: 'box-1', sequence: 0 });
    pi.add('open');
    const store = pi.newStore();
    const { heard } = listen(store);
    const opening = store.open('/repo', 'open');
    const read = pi.hold('getSession:open');
    await settle();
    await pi.emit('session.lifecycle', 'draft', { state: 'busy' }, { sequence: 3, draft: true, streamEpoch: pi.epoch, stream: undefined });
    expect(heard).toEqual([3]);
    await read.release();
    await opening;
    expect(heard).toEqual([3]);
    expect(rowOf(store, 'draft')).toBeUndefined();
  });
});

test('a link to open is opened once, even when it is replayed after older messages were loaded', async () => {
  const session = pi.add('s1', { messages: [user('new')], older: [user('old')] });
  const store = await pi.attach('/repo', 's1');
  const opened: number[] = [];
  store.subscribeOpenRequests((event) => opened.push(event.sequence));
  const request = () => pi.emit('session.openUrl', 's1', {
    id: 'r1', url: 'http://localhost:5173/', attributed: true, createdAt: 1, serverNow: 1,
  }, { sequence: 11 });
  await request();
  session.lastSequence = 4;
  await store.loadOlderMessages('s1');
  await request();
  expect(opened).toEqual([11]);
});

test('a closed extension screen is reported once, as it was, and only if it was shown here', async () => {
  pi.add('s1');
  const store = await pi.attach('/repo', 's1');
  const seen: unknown[] = [];
  store.subscribeExtensionSurfaceDismissals((dismissal) => seen.push(dismissal));
  const close = (surfaceId: string, sequence: number) =>
    pi.emit('extension.custom.dismiss', 's1', { surfaceId, reason: 'cancelled' }, { sequence });
  await close('never-shown', 1);
  await pi.emit('extension.custom', 's1', {
    surfaceId: 'custom-1', title: '/pick', mode: 'overlay', capturing: true, hidden: false, focused: true, z: 1,
  }, { sequence: 2 });
  await close('custom-1', 3);
  await close('custom-1', 3);
  expect(seen).toEqual([expect.objectContaining({
    sessionId: 's1', reason: 'cancelled', surface: expect.objectContaining({ surfaceId: 'custom-1', title: '/pick' }),
  })]);
});

test('a command or tool that may have changed files asks for fresh Git state, in a session not on screen too', async () => {
  pi.add('s1');
  pi.add('s2');
  await pi.attach('/repo', 's1');
  const asked: unknown[] = [];
  const stop = sessionEvents.onGitRefreshHint((hint) => asked.push(hint));
  const tool = (name: string, input: unknown) => pi.emit('session.tool.end', 's2', {
    partId: name, messageId: 'a1', toolCallId: name, name, state: 'completed', input,
  });
  await tool('read', { path: 'a.ts' });
  await tool('write', { path: '/repo/new.ts' });
  await tool('crew', { task: 'fix it' });
  await tool('bash', { command: 'make' });
  for (const phase of ['running', 'completed']) {
    await pi.emit('session.bash', 's2', { bash: { id: 'c1', command: 'touch c', phase, startedAt: 1 } });
  }
  stop();
  expect(asked).toEqual([
    { directory: '/repo', paths: ['new.ts'] }, { directory: '/repo' }, { directory: '/repo' }, { directory: '/repo' },
  ]);
});
