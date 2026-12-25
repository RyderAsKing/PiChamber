import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import type { PiSessionStore } from '@/apps/pi-session-store';
import { PiRequestError } from '@/lib/pi/client';
import type { PiSessionListItem } from '@/lib/pi/protocol';
import { useConfigStore } from '@/stores/useConfigStore';
import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';
import {
  applyArchiveChange,
  applyDetailMessageCount,
  applyDirectoryListToCatalog,
  applyLifecycleChange,
  applyTitleGenerating,
  initialCatalog,
  listLiveSessionRecordsFromCatalog,
  listUiSessionsFromCatalog,
  liveSessionRecordToUiSession,
  recordFromSession,
  upsertRecord,
  upsertStubRecord,
  type PiSessionCatalogState,
} from '@/sync/pi-session-catalog';
import { getSessionLifecycleOrderValue } from '@/sync/session-ordering';

import { FakePi, settle } from './__tests__/fake-pi';

let pi: FakePi;
beforeEach(() => { pi = new FakePi(); });
afterEach(() => pi.dispose());

const catalogOf = (store: PiSessionStore) => store.getState().catalog;
const rowOf = (store: PiSessionStore, id: string) => catalogOf(store).byId.get(id);
const members = (store: PiSessionStore, directory: string) => [...catalogOf(store).byDirectory.get(directory) ?? []];

/** A store attached to `/repo`, where session `open` is open. */
const attach = async (): Promise<PiSessionStore> => {
  pi.add('open');
  return pi.attach('/repo', 'open');
};

describe('session rows from listings', () => {
  test('each folder has its own rows, and a failed one keeps what it had', async () => {
    pi.add('b1', { directory: '/repo-b' });
    const store = await attach();
    await store.refreshDirectoryCatalog('/repo-b');
    pi.fail('listSessions:/repo-b', new PiRequestError('DAEMON_UNAVAILABLE'));
    expect((await store.refreshDirectoryCatalog('/repo-b')).ok).toBe(false);
    pi.fail('listSessions:/repo-c', new PiRequestError('DAEMON_UNAVAILABLE'));
    await store.refreshDirectoryCatalog('/repo-c');
    expect([...catalogOf(store).byId.keys()]).toEqual(['open', 'b1']);
    expect([...catalogOf(store).listStatusByDirectory]).toEqual([['/repo', 'ready'], ['/repo-b', 'failed'], ['/repo-c', 'failed']]);

    // Leaving this server forgets all of it.
    store.clear();
    expect(catalogOf(store)).toEqual(initialCatalog());
  });

  test('a session that moved folders stays in the new one when the old folder is listed again', async () => {
    const session = pi.add('s1');
    const store = await attach();
    session.directory = '/repo-b';
    await store.refreshDirectoryCatalog('/repo-b');
    await store.refreshDirectoryCatalog('/repo');
    expect(members(store, '/repo')).toEqual(['open']);
    expect(members(store, '/repo-b')).toEqual(['s1']);
    expect(rowOf(store, 's1')?.directory).toBe('/repo-b');
  });

  test('creating, renaming, archiving and deleting change the row at once', async () => {
    pi.add('older');
    const store = await attach();
    const id = await store.create('New chat');
    expect(members(store, '/repo')).toEqual([id, 'older', 'open']);
    expect(rowOf(store, id)).toMatchObject({ title: 'New chat', archived: false });
    await store.rename(id, 'Renamed');
    expect(rowOf(store, id)?.title).toBe('Renamed');
    await store.archive(id, true);
    expect(rowOf(store, id)?.archived).toBe(true);
    await store.remove(id);
    expect(rowOf(store, id)).toBeUndefined();
    expect(members(store, '/repo')).toEqual(['older', 'open']);
  });
});

describe('creating a session', () => {
  test('in a sandboxed folder marks its row before the folder is listed again', async () => {
    const store = await attach();
    pi.boxes.set('/repo', { stream: 'box', epoch: 'box-1', sequence: 0 });
    const id = await store.create('New chat');
    expect(rowOf(store, id)?.sandboxed).toBe(true);
  });

  const model = { providerId: 'anthropic', modelId: 'opus' };
  const settings = {
    version: 1,
    defaultModel: model,
    defaultThinking: 'high',
    defaultThinkingByModel: { 'anthropic/opus': 'minimal' },
  };

  test('uses the saved thinking level for the default model', async () => {
    const store = await attach();
    pi.settings = settings;
    await store.create('New chat');
    expect(pi.inputs.get('createSession')![0][0]).toMatchObject({ model, thinking: 'minimal' });
  });

  test('with a chosen model needs no settings request before the first prompt', async () => {
    const previous = useConfigStore.getState();
    useConfigStore.setState({
      isInitialized: true,
      settingsDefaultThinking: undefined,
      settingsDefaultThinkingByModel: { 'anthropic/opus': 'high' },
    });
    try {
      const store = await attach();
      const id = await store.create('New chat', { model, select: false });
      await store.prompt(id, 'hello', 'prompt', undefined, { knownEmptyTranscript: true });
      expect(pi.requests).toEqual(['createSession', `sendPrompt:${id}`]);
      expect(pi.inputs.get('createSession')![0][0]).toMatchObject({ thinking: 'high' });
    } finally {
      useConfigStore.setState(previous, true);
    }
  });
});

describe('session rows from events', () => {
  for (const opened of [true, false]) test(`a retry of a chat ${opened ? 'opened' : 'never opened'} here shows until the next request produces output, and other rows are untouched`, async () => {
    pi.add('b1', { directory: '/repo-b', updatedAt: 10 });
    const store = await attach();
    await store.refreshDirectoryCatalog('/repo-b');
    if (opened) await store.ensureHydrated('b1');
    const untouched = rowOf(store, 'open');
    const retry = { attempt: 2, next: 5_000, message: 'provider unavailable' };
    await pi.emit('session.lifecycle', 'b1', { state: 'busy' });
    expect(rowOf(store, 'b1')?.lifecycle).toBe('busy');
    await pi.emit('session.lifecycle', 'b1', { state: 'retry', ...retry });
    // Pi reports busy again before the retried request has answered.
    await pi.emit('session.lifecycle', 'b1', { state: 'busy' });
    expect(rowOf(store, 'b1')).toMatchObject({ lifecycle: 'retry', retry });

    await pi.emit('assistant.message.start', 'b1', { messageId: 'a1', role: 'assistant', startedAt: 6_000 });
    await pi.emit('assistant.message.delta', 'b1', { messageId: 'a1', contentIndex: 0, delta: 'recovered' });
    expect(rowOf(store, 'b1')?.lifecycle).toBe('busy');
    expect(rowOf(store, 'b1')?.retry).toBeUndefined();
    // Running is not the user's activity: the row keeps its place.
    expect(rowOf(store, 'b1')?.updatedAt).toBe(10);
    expect(rowOf(store, 'open')).toBe(untouched);
  });

  test('a session from another device appears before any listing and stays running once listed', async () => {
    const store = await attach();
    pi.add('remote', { directory: '/repo-b' });
    await pi.emit('session.lifecycle', 'remote', { state: 'busy' });
    await pi.emit('assistant.message.start', 'remote', {
      messageId: 'u1', role: 'user', text: 'Inspect this report\n\nDetails below', startedAt: 2,
    });
    expect(members(store, '/repo-b')).toEqual(['remote']);
    expect(rowOf(store, 'remote')).toMatchObject({ title: 'Inspect this report', lifecycle: 'busy' });
    await store.refreshDirectoryCatalog('/repo-b');
    expect(rowOf(store, 'remote')).toMatchObject({ title: 'remote', lifecycle: 'busy' });
  });

  test('a session keeps its name through prompts, and clearing the name falls back to the first prompt', async () => {
    pi.add('s1', { row: { preview: 'Inspect this report\n\nDetails' } });
    const store = await attach();
    await pi.emit('session.updated', 's1', { title: 'Custom name' });
    await pi.emit('assistant.message.start', 's1', { messageId: 'u1', role: 'user', text: 'A follow-up', startedAt: 2 });
    expect(rowOf(store, 's1')?.title).toBe('Custom name');
    await pi.emit('session.updated', 's1', { title: '' });
    expect(rowOf(store, 's1')?.title).toBe('Inspect this report');
  });

  test('a running title generation shows until it ends, or until a snapshot says it is over', async () => {
    pi.add('s1', { title: 'why is the sky blue', updatedAt: 5 });
    const store = await attach();
    await pi.emit('session.title', 's1', { generating: true });
    // A listing says nothing about generation, so it cannot end one.
    await store.refreshDirectoryCatalog('/repo');
    expect(rowOf(store, 's1')).toMatchObject({ titleGenerating: true, title: 'why is the sky blue', updatedAt: 5 });
    await pi.emit('session.title', 's1', { generating: false });
    expect(rowOf(store, 's1')?.titleGenerating).toBeUndefined();

    await pi.emit('session.title', 's1', { generating: true });
    await pi.emitSnapshot('s1');
    expect(rowOf(store, 's1')?.titleGenerating).toBeUndefined();
  });

  test('neither a title generation nor a cleared name creates a row for an unknown session', async () => {
    const store = await attach();
    await pi.emit('session.title', 'unknown', { generating: true });
    await pi.emit('session.updated', 'unknown', { title: '' });
    expect(rowOf(store, 'unknown')).toBeUndefined();
  });
});

describe('a listing that was read before a change', () => {
  /** Start listing `/repo`, make a change, then let the older answer arrive. */
  const duringList = async (store: PiSessionStore, change: () => Promise<unknown>) => {
    const answer = pi.hold('listSessions:/repo');
    const listed = store.refreshDirectoryCatalog('/repo');
    await settle();
    await change();
    await answer.release();
    return listed;
  };

  test('keeps a session created meanwhile', async () => {
    const store = await attach();
    let id = '';
    await duringList(store, async () => { id = await store.create('fresh', { select: false }); });
    expect(rowOf(store, id)?.title).toBe('fresh');
    expect(members(store, '/repo')).toEqual([id, 'open']);
  });

  test('keeps a rename and an archive made meanwhile, and orders a renamed row by its new time', async () => {
    pi.add('s1', { title: 'old', updatedAt: 10 });
    pi.add('s2', { title: 'old' });
    const store = await attach();
    const ordered = { id: 's1', time: { created: 1, updated: 10 } } as never;
    expect(getSessionLifecycleOrderValue(ordered, new Map())).toBe(10);
    await duringList(store, async () => {
      await store.rename('s1', 'new');
      await store.rename('s2', 'new');
      await store.archive('s2', true);
    });
    expect(rowOf(store, 's1')?.title).toBe('new');
    expect(rowOf(store, 's1')!.updatedAt).toBeGreaterThan(10);
    expect(getSessionLifecycleOrderValue(ordered, new Map())).toBe(rowOf(store, 's1')!.updatedAt);
    expect(rowOf(store, 's2')).toMatchObject({ title: 'new', archived: true });
    expect(rowOf(store, 's2')!.archivedAt!).toBeGreaterThan(10);
  });

  for (const known of [true, false]) {
    test(`does not bring back a deleted session that was ${known ? 'listed' : 'never listed'} here`, async () => {
      if (known) pi.add('gone');
      const store = await attach();
      if (!known) pi.add('gone');
      await duringList(store, () => store.remove('gone'));
      expect(rowOf(store, 'gone')).toBeUndefined();
      expect(members(store, '/repo')).toEqual(['open']);
    });
  }

  test('keeps a session in the folder it moved to meanwhile', async () => {
    const session = pi.add('s1');
    const store = await attach();
    await duringList(store, async () => {
      session.directory = '/repo-b';
      await store.refreshDirectoryCatalog('/repo-b');
    });
    expect(rowOf(store, 's1')?.directory).toBe('/repo-b');
    expect(members(store, '/repo-b')).toEqual(['s1']);
    expect(members(store, '/repo')).toEqual(['open']);
  });

  test('keeps a prompt made meanwhile running and recent', async () => {
    pi.add('s1', { updatedAt: 10 });
    const store = await attach();
    let promptedAt = 0;
    await duringList(store, async () => {
      await store.prompt('s1', 'hello', 'prompt');
      promptedAt = rowOf(store, 's1')!.updatedAt;
    });
    expect(promptedAt).toBeGreaterThan(10);
    expect(rowOf(store, 's1')).toMatchObject({ updatedAt: promptedAt, lifecycle: 'busy' });
  });

  // Only what changed here is kept: the listing still decides the rest of the row.
  test('takes the name and archive state from the listing when only live state changed meanwhile', async () => {
    const session = pi.add('s1', { title: 'old' });
    const store = await attach();
    Object.assign(session, { title: 'renamed elsewhere', archived: true, timeArchived: 7 });
    await duringList(store, async () => {
      await pi.emit('session.lifecycle', 's1', { state: 'busy' });
      await store.ensureHydrated('s1');
    });
    expect(rowOf(store, 's1')).toMatchObject({
      title: 'renamed elsewhere', archived: true, archivedAt: 7, lifecycle: 'busy',
    });
  });

  test('keeps rows it left out when they were seen running or renamed meanwhile, and adopts new ones', async () => {
    const running = pi.add('running');
    const renamed = pi.add('renamed', { title: 'old' });
    pi.add('dropped');
    const store = await attach();
    for (const id of ['running', 'renamed', 'dropped']) pi.sessions.delete(id);
    pi.add('fresh');
    await duringList(store, async () => {
      pi.sessions.set('running', running);
      pi.sessions.set('renamed', renamed);
      await pi.emit('session.lifecycle', 'running', { state: 'busy' });
      await store.rename('renamed', 'new');
    });
    expect(members(store, '/repo').sort()).toEqual(['fresh', 'open', 'renamed', 'running']);
    expect(rowOf(store, 'running')).toMatchObject({ title: 'running', lifecycle: 'busy' });
    expect(rowOf(store, 'renamed')?.title).toBe('new');
  });

  test('keeps a rename made while the folder is being opened', async () => {
    const store = await attach();
    pi.add('b1', { directory: '/repo-b', title: 'old' });
    await pi.emit('session.updated', 'b1', { title: 'old' });
    const answer = pi.hold('listSessions:/repo-b');
    const focus = store.focusProject('/repo-b', null);
    await settle();
    await store.rename('b1', 'new');
    await answer.release();
    await focus;
    expect(rowOf(store, 'b1')?.title).toBe('new');
  });

  test('changes nothing but the folder status when it fails', async () => {
    pi.add('s1', { title: 'old' });
    const store = await attach();
    pi.fail('listSessions:/repo', new PiRequestError('DAEMON_UNAVAILABLE'));
    const result = await duringList(store, () => store.rename('s1', 'new'));
    expect(result.ok).toBe(false);
    expect(rowOf(store, 's1')?.title).toBe('new');
    expect(catalogOf(store).listStatusByDirectory.get('/repo')).toBe('failed');
  });

  test('loses to a listing that was asked for later', async () => {
    const store = await attach();
    pi.add('stale');
    await duringList(store, async () => {
      pi.sessions.delete('stale');
      pi.add('fresh');
      await store.refreshDirectoryCatalog('/repo');
    });
    expect(members(store, '/repo').sort()).toEqual(['fresh', 'open']);
  });

  test('is dropped after a switch to another server, like every other late answer', async () => {
    pi.add('s1');
    const store = await attach();
    const answers = [pi.hold('archiveSession'), pi.hold('renameSession')];
    await duringList(store, async () => {
      void store.archive('s1', true);
      void store.rename('s1', 'stale');
      await settle();
      store.clear();
    });
    for (const answer of answers) await answer.release();
    expect(catalogOf(store).byId.size).toBe(0);
  });
});

describe('listing many folders', () => {
  test('lists two folders at a time', async () => {
    const store = pi.newStore();
    const answers = ['/a', '/b', '/c'].map((directory) => pi.hold(`listSessions:${directory}`));
    const pass = store.refreshAllDirectoryCatalogs(['/a', '/b', '/c']);
    await settle();
    expect(pi.requests).toEqual(['listSessions:/a', 'listSessions:/b']);
    for (const answer of answers) await answer.release();
    await pass;
    expect(pi.requests).toHaveLength(3);
  });

  test('asks once for a folder that two passes want at the same time', async () => {
    const store = pi.newStore();
    const answers = ['/a', '/b', '/c', '/d'].map((directory) => pi.hold(`listSessions:${directory}`));
    const passes = [
      store.refreshAllDirectoryCatalogs(['/a', '/b', '/c']),
      store.refreshAllDirectoryCatalogs(['/b', '/c', '/d']),
    ];
    await settle();
    for (const answer of answers) await answer.release();
    await Promise.all(passes);
    expect([...pi.requests].sort()).toEqual(['listSessions:/a', 'listSessions:/b', 'listSessions:/c', 'listSessions:/d']);
    // Sharing ends with the pass: the next one asks again.
    await store.refreshAllDirectoryCatalogs(['/a']);
    expect(pi.requests).toHaveLength(5);
  });
});

describe('catalog updates', () => {
  type Row = Partial<PiSessionListItem['session']> & { id: string; preview?: string };
  const list = (state: PiSessionCatalogState, directory: string, rows: Row[]) => applyDirectoryListToCatalog(
    state,
    directory,
    rows.map(({ preview, ...session }) => ({
      session: { directory, title: session.id, createdAt: 1, updatedAt: 5, ...session },
      updatedAt: 5,
      ...(preview === undefined ? {} : { preview }),
    }) as PiSessionListItem),
    100,
  );

  test('an unchanged listing or a repeated value keeps every reference', () => {
    const rows: Row[] = [{ id: 's1', sandboxed: true }, { id: 's2', pendingSwitch: { to: 'nono' } }];
    const state = list(initialCatalog(), '/repo', rows);
    expect(list(state, '/repo', rows)).toBe(state);
    expect(applyLifecycleChange(state, 's1', 'idle')).toBe(state);
    expect(applyTitleGenerating(state, 's1', false)).toBe(state);
    expect(applyTitleGenerating(state, 'unknown', true)).toBe(state);
    const generating = applyTitleGenerating(state, 's1', true);
    expect(applyTitleGenerating(generating, 's1', true)).toBe(generating);
    const renamed = list(state, '/repo', [{ id: 's1', sandboxed: true, title: 'new' }, rows[1]]);
    expect(renamed.byId.get('s2')).toBe(state.byId.get('s2'));
  });

  test('a listing sets and clears the sandbox marks, but a missing message count is not zero', () => {
    const before = list(initialCatalog(), '/repo', [
      { id: 's1', sandboxed: true, messageCount: 3 },
      { id: 's2', pendingSwitch: { to: 'nono' }, messageCount: 0 },
      { id: 's3', pendingSwitch: { to: 'docker' } as never },
      { id: 'elsewhere', directory: '/repo-b' },
    ]);
    expect([...before.byId.keys()]).toEqual(['s1', 's2', 's3']);
    expect(before.byId.get('s1')?.sandboxed).toBe(true);
    expect(before.byId.get('s2')?.pendingSwitch).toEqual({ to: 'nono' });
    expect(before.byId.get('s3')?.pendingSwitch).toBeUndefined();

    const after = list(before, '/repo', [{ id: 's1' }, { id: 's2', sandboxed: true, messageCount: 4 }]);
    expect(after.byId.get('s1')).toMatchObject({ messageCount: 3 });
    expect(after.byId.get('s1')?.sandboxed).toBeUndefined();
    expect(after.byId.get('s2')).toMatchObject({ sandboxed: true, messageCount: 4 });
    expect(after.byId.get('s2')?.pendingSwitch).toBeUndefined();
  });

  test('a missing or unusable message count is unknown and never clears a known one', () => {
    const row = (messageCount?: number) => recordFromSession(
      { id: 's1', directory: '/repo', createdAt: 1, updatedAt: 1, ...(messageCount === undefined ? {} : { messageCount }) },
      catalog.byId.get('s1'),
    );
    let catalog = upsertStubRecord(initialCatalog(), 's1', '/repo', 'idle');
    const count = (value: unknown) => applyDetailMessageCount(catalog, 's1', '/repo', value);
    for (const unusable of [undefined, 'zero', -1]) expect(count(unusable)).toBe(catalog);
    catalog = count(0);
    expect(catalog.byId.get('s1')?.messageCount).toBe(0);
    for (const same of [undefined, 0]) expect(count(same)).toBe(catalog);
    catalog = upsertRecord(catalog, row());
    expect(catalog.byId.get('s1')?.messageCount).toBe(0);
    expect(row(2).messageCount).toBe(2);
  });

  test('archive time is what the server or the archive action says, never a guess', () => {
    let state = list(initialCatalog(), '/repo', [
      { id: 'archived', archived: true, timeArchived: 40 },
      { id: 'restored', archived: true, timeArchived: 0 },
      { id: 'active' },
    ]);
    const shown = (id: string) => liveSessionRecordToUiSession(state.byId.get(id)!).time;
    expect(shown('archived')).toEqual({ created: 1, updated: 5, archived: 40 });
    expect(shown('restored')).toEqual({ created: 1, updated: 5 });
    expect(shown('active')).toEqual({ created: 1, updated: 5 });

    state = applyArchiveChange(state, 'active', true, 50);
    // Archiving is not activity, so only the archive time changes.
    expect(shown('active')).toEqual({ created: 1, updated: 5, archived: 50 });
    // Archiving again keeps the first time.
    state = applyArchiveChange(state, 'archived', true);
    expect(state.byId.get('archived')?.archivedAt).toBe(40);
    state = applyArchiveChange(state, 'archived', false);
    expect(state.byId.get('archived')?.archivedAt).toBeUndefined();
    state = applyArchiveChange(state, 'archived', true);
    expect(state.byId.get('archived')?.archivedAt).toBeUndefined();
    // A row with no known time still reads as archived.
    expect(shown('archived')).toEqual({ created: 1, updated: 5, archived: 5 });
  });

  test('only running and retrying sessions count as live, and a listing keeps retry details', () => {
    const retry = { attempt: 2, next: 5_000, message: 'provider unavailable' };
    let state = list(initialCatalog(), '/repo', [{ id: 'idle' }, { id: 'busy' }, { id: 'retry' }]);
    state = applyLifecycleChange(applyLifecycleChange(state, 'busy', 'busy'), 'retry', 'retry', retry);
    expect(listLiveSessionRecordsFromCatalog(state).map((record) => record.id)).toEqual(['busy', 'retry']);
    state = list(state, '/repo', [{ id: 'retry', title: 'renamed' }]);
    expect(state.byId.get('retry')?.retry).toBe(retry);
  });

  test('a folder view shows its own sessions, with both spellings of the home folder in one view', () => {
    getDeferredSafeStorage().setItem('homeDirectory', '/home/tester');
    try {
      let state = list(initialCatalog(), '/repo', [{ id: 's1' }, { id: 'old', archived: true, timeArchived: 4 }]);
      state = list(state, '~', [{ id: 'shared' }, { id: 'tilde' }]);
      state = list(state, '/home/tester', [{ id: 'shared' }, { id: 'expanded' }]);
      const ids = (options: Parameters<typeof listUiSessionsFromCatalog>[1]) => (
        listUiSessionsFromCatalog(state, options).map((session) => session.id).sort()
      );
      expect(ids({})).toEqual(['expanded', 's1', 'shared', 'tilde']);
      expect(ids({ directory: undefined, archived: true })).toEqual(['old']);
      expect(ids({ directory: '/repo' })).toEqual(['s1']);
      expect(ids({ directory: '/home/tester' })).toEqual(['expanded', 'shared', 'tilde']);
      // No folder in focus is an empty view, not every session.
      expect(ids({ directory: null })).toEqual([]);
      expect(ids({ directory: '' })).toEqual([]);
    } finally {
      getDeferredSafeStorage().removeItem('homeDirectory');
    }
  });
});
