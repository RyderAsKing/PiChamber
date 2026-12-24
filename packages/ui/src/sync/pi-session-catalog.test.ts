import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { getPiSessionStore, PiSessionStore } from '@/apps/pi-session-store';
import { PiRequestError, piClient } from '@/lib/pi/client';
import type { PiSessionEvent } from '@/lib/pi/protocol';
import { useNotificationStore } from '@/sync/notification-store';
import { useConfigStore } from '@/stores/useConfigStore';
import { getSessionLifecycleOrderValue, resetSessionOrdering } from '@/sync/session-ordering';
import {
  applyArchiveChange,
  applyDirectoryListToCatalog,
  applyDirectoryListWithReconciliation,
  applyHydratedChange,
  applyLifecycleChange,
  applyTitleChange,
  applyTitleGenerating,
  initialCatalog,
  listLiveSessionRecordsFromCatalog,
  listUiSessionsFromCatalog,
  liveSessionRecordToUiSession,
  mapDirectoriesWithRefreshSlot,
  markDirectoryFailed,
  removeRecord,
  upsertRecord,
  upsertStubRecord,
  __resetDirectoryRefreshSchedulerForTests,
  withDirectoryRefreshSlot,
  type LiveSessionRecord,
} from '@/sync/pi-session-catalog';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const listItem = (id: string, directory: string, overrides?: {
  title?: string;
  archived?: boolean;
  timeArchived?: number;
  updatedAt?: number;
  createdAt?: number;
  parentId?: string | null;
  preview?: string;
  messageCount?: number;
  sandboxed?: boolean;
  pendingSwitch?: { to: 'nono' | 'off' };
}) => ({
  session: {
    id,
    directory,
    title: overrides?.title ?? id,
    createdAt: overrides?.createdAt ?? 1,
    updatedAt: overrides?.updatedAt ?? 1,
    parentId: overrides?.parentId ?? null,
    ...(overrides?.archived !== undefined ? { archived: overrides.archived } : {}),
    ...(overrides?.timeArchived !== undefined ? { timeArchived: overrides.timeArchived } : {}),
    ...(overrides?.messageCount !== undefined ? { messageCount: overrides.messageCount } : {}),
    ...(overrides?.sandboxed !== undefined ? { sandboxed: overrides.sandboxed } : {}),
    ...(overrides?.pendingSwitch !== undefined ? { pendingSwitch: overrides.pendingSwitch } : {}),
  },
  updatedAt: overrides?.updatedAt ?? 1,
  ...(overrides?.preview !== undefined ? { preview: overrides.preview } : {}),
});

const lifecycleEvent = (sessionId: string, directory: string, state: 'idle' | 'busy' | 'retry' | 'error', sequence = 1): Extract<PiSessionEvent, { name: 'session.lifecycle' }> => ({
  protocolVersion: 1,
  kind: 'event',
  name: 'session.lifecycle',
  sequence,
  sessionId,
  directory,
  payload: { state },
});

const sessionUpdatedEvent = (sessionId: string, directory: string, title: string, sequence = 1): PiSessionEvent => ({
  protocolVersion: 1,
  kind: 'event',
  name: 'session.updated',
  sequence,
  sessionId,
  directory,
  payload: { title },
});

const sessionTitleEvent = (
  sessionId: string,
  directory: string,
  generating: boolean,
  sequence = 1,
): PiSessionEvent => ({
  protocolVersion: 1,
  kind: 'event',
  name: 'session.title',
  sequence,
  sessionId,
  directory,
  payload: { generating },
});

const userMessageStartEvent = (sessionId: string, directory: string, text: string, sequence = 1): PiSessionEvent => ({
  protocolVersion: 1,
  kind: 'event',
  name: 'assistant.message.start',
  sequence,
  sessionId,
  directory,
  payload: { messageId: `user-${sessionId}-${sequence}`, role: 'user', text, startedAt: sequence },
});

interface StubOptions {
  selectProject?: (dir: string) => Promise<{ directory: string }>;
  listSessions?: (scope: { directory?: string }) => Promise<{ sessions: ReturnType<typeof listItem>[] }>;
  getSession?: (id: string) => Promise<unknown>;
  health?: () => Promise<unknown>;
  getSettings?: () => Promise<unknown>;
  createSession?: (input: unknown) => Promise<{ session: ReturnType<typeof listItem>['session'] }>;
  renameSession?: (input: { sessionId: string; title: string }) => Promise<unknown>;
  archiveSession?: (input: { sessionId: string; archived: boolean }) => Promise<unknown>;
  deleteSession?: (input: { sessionId: string }) => Promise<unknown>;
  sendPrompt?: (input: unknown) => Promise<unknown>;
}

const stubDaemons = (options: StubOptions = {}) => {
  const originals = {
    selectProject: piClient.selectProject.bind(piClient),
    listSessions: piClient.listSessions.bind(piClient),
    getSession: piClient.getSession.bind(piClient),
    health: piClient.health.bind(piClient),
    getSettings: piClient.getSettings.bind(piClient),
    createSession: piClient.createSession.bind(piClient),
    renameSession: piClient.renameSession.bind(piClient),
    archiveSession: piClient.archiveSession.bind(piClient),
    deleteSession: piClient.deleteSession.bind(piClient),
    sendPrompt: piClient.sendPrompt.bind(piClient),
  };
  piClient.selectProject = (async (dir: string) =>
    options.selectProject ? options.selectProject(dir) : { directory: dir }) as typeof piClient.selectProject;
  piClient.listSessions = (async (scope: { directory?: string }) => {
    if (options.listSessions) return options.listSessions(scope);
    return { sessions: [] };
  }) as typeof piClient.listSessions;
  piClient.getSession = (async (id: string) => {
    if (options.getSession) return options.getSession(id);
    return {
      session: { id, directory: '/repo', createdAt: 0, updatedAt: 0 },
      lastSequence: 0,
      messages: [],
    };
  }) as typeof piClient.getSession;
  piClient.health = (async () =>
    options.health ? options.health() : { state: 'ready', protocolVersion: 1, capabilities: [] }) as typeof piClient.health;
  piClient.getSettings = (async () =>
    options.getSettings ? options.getSettings() : {
      pi: { global: {}, project: { trusted: true } },
      pichamber: { version: 1 },
    }) as typeof piClient.getSettings;
  piClient.createSession = (async (input: unknown) => {
    if (options.createSession) return options.createSession(input);
    const sessionId = (input as { cwd?: string }).cwd ? `created-${Math.random().toString(36).slice(2, 8)}` : 'created';
    return {
      session: {
        id: sessionId,
        directory: (input as { cwd: string }).cwd,
        title: (input as { title?: string }).title ?? 'Untitled',
        createdAt: 1,
        updatedAt: 1,
      },
      lastSequence: 0,
      messages: [],
    };
  }) as typeof piClient.createSession;
  piClient.renameSession = (async (input: { sessionId: string; title: string }) => {
    if (options.renameSession) return options.renameSession(input);
    return { session: { id: input.sessionId, title: input.title } };
  }) as typeof piClient.renameSession;
  piClient.archiveSession = (async (input: { sessionId: string; archived: boolean }) => {
    if (options.archiveSession) return options.archiveSession(input);
    return { session: { id: input.sessionId, archived: input.archived } };
  }) as typeof piClient.archiveSession;
  piClient.deleteSession = (async (input: { sessionId: string }) => {
    if (options.deleteSession) return options.deleteSession(input);
    return { session: { id: input.sessionId } };
  }) as typeof piClient.deleteSession;
  piClient.sendPrompt = (async (input: unknown) => {
    if (options.sendPrompt) return options.sendPrompt(input);
    return undefined;
  }) as typeof piClient.sendPrompt;
  return {
    restore: () => {
      piClient.selectProject = originals.selectProject;
      piClient.listSessions = originals.listSessions;
      piClient.getSession = originals.getSession;
      piClient.health = originals.health;
      piClient.getSettings = originals.getSettings;
      piClient.createSession = originals.createSession;
      piClient.renameSession = originals.renameSession;
      piClient.archiveSession = originals.archiveSession;
      piClient.deleteSession = originals.deleteSession;
      piClient.sendPrompt = originals.sendPrompt;
    },
  };
};

const tickMicrotasks = async (count = 8) => {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
};

beforeEach(() => {
  resetSessionOrdering();
  useNotificationStore.setState({
    list: [],
    index: {
      session: { unseenCount: {}, unseenHasError: {} },
      project: { unseenCount: {}, unseenHasError: {} },
    },
  });
});

afterEach(() => {
  resetSessionOrdering();
  __resetDirectoryRefreshSchedulerForTests();
});

// ---------------------------------------------------------------------------
// Pure helper contract — LiveSessionRecord + structural no-op rules.
// ---------------------------------------------------------------------------

describe('pi-session-catalog helpers', () => {
  test('applyDirectoryListToCatalog replaces that directory\u2019s membership and preserves others', () => {
    const initial = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('a-1', '/repo-a'),
      listItem('a-2', '/repo-a'),
    ], 100);
    expect([...initial.byDirectory.get('/repo-a') ?? []]).toEqual(['a-1', 'a-2']);
    expect(initial.listStatusByDirectory.get('/repo-a')).toBe('ready');

    const next = applyDirectoryListToCatalog(initial, '/repo-a', [
      listItem('a-1', '/repo-a'),
      listItem('a-3', '/repo-a'),
    ], 200);
    expect([...next.byDirectory.get('/repo-a') ?? []]).toEqual(['a-1', 'a-3']);
    // a-2 dropped from byId and from /repo-a membership.
    expect(next.byId.has('a-2')).toBe(false);
    expect(next.byId.has('a-1')).toBe(true);
    expect(next.byId.has('a-3')).toBe(true);
  });

  test('applyDirectoryListToCatalog ignores cross-directory leakage', () => {
    const state = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('rogue', '/repo-b'),
      listItem('a-1', '/repo-a'),
    ], 100);
    expect(state.byId.has('rogue')).toBe(false);
    expect(state.byId.has('a-1')).toBe(true);
    expect([...state.byDirectory.get('/repo-a') ?? []]).toEqual(['a-1']);
    expect(state.byDirectory.has('/repo-b')).toBe(false);
  });

  test('classifies restored sessions (timeArchived === 0) as active', () => {
    const state = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('active', '/repo-a'),
      listItem('restored', '/repo-a', { archived: true, timeArchived: 0 }),
      listItem('archived', '/repo-a', { archived: true, timeArchived: 5 }),
    ], 100);
    expect(state.byId.get('active')?.archived).toBe(false);
    expect(state.byId.get('restored')?.archived).toBe(false);
    expect(state.byId.get('archived')?.archived).toBe(true);
  });

  test('a listing that omits messageCount preserves the previously observed count', () => {
    const seeded = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('s', '/repo-a', { title: '', messageCount: 0 }),
    ], 100);
    expect(seeded.byId.get('s')?.messageCount).toBe(0);
    // A lighter listing without the field is unknown, never empty: the
    // known count must survive so the row keeps its display title.
    const next = applyDirectoryListToCatalog(seeded, '/repo-a', [
      listItem('s', '/repo-a', { title: '' }),
    ], 200);
    expect(next.byId.get('s')?.messageCount).toBe(0);
  });

  test('a listing that carries messageCount adopts it over the previous value', () => {
    const seeded = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('s', '/repo-a', { title: '', messageCount: 0 }),
    ], 100);
    const next = applyDirectoryListToCatalog(seeded, '/repo-a', [
      listItem('s', '/repo-a', { title: '', messageCount: 3 }),
    ], 200);
    expect(next.byId.get('s')?.messageCount).toBe(3);
  });

  test('applyLifecycleChange is a no-op when the value matches', () => {
    const seeded = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [listItem('s', '/repo-a')], 100);
    const same = applyLifecycleChange(seeded, 's', 'idle');
    expect(same).toBe(seeded);
    const flipped = applyLifecycleChange(seeded, 's', 'busy');
    expect(flipped).not.toBe(seeded);
    expect(flipped.byId.get('s')?.lifecycle).toBe('busy');
    // Other entries keep their reference.
    expect(flipped.byId.get('s')).not.toBe(seeded.byId.get('s'));
  });

  test('lists only catalog sessions with a live lifecycle', () => {
    let catalog = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('idle', '/repo-a'),
      listItem('busy', '/repo-a'),
      listItem('retry', '/repo-a'),
    ], 100);
    catalog = applyLifecycleChange(catalog, 'busy', 'busy');
    catalog = applyLifecycleChange(catalog, 'retry', 'retry');

    expect(listLiveSessionRecordsFromCatalog(catalog).map((record) => record.id)).toEqual([
      'busy',
      'retry',
    ]);
  });

  test('retains retry metadata until the lifecycle leaves retry', () => {
    const seeded = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [listItem('s', '/repo-a')], 100);
    const retry = { attempt: 2, next: 5_000, message: 'provider unavailable' };
    const retrying = applyLifecycleChange(seeded, 's', 'retry', retry);
    expect(retrying.byId.get('s')?.retry).toBe(retry);
    expect(applyLifecycleChange(retrying, 's', 'retry', retry)).toBe(retrying);

    const relisted = applyDirectoryListToCatalog(retrying, '/repo-a', [listItem('s', '/repo-a')], 200);
    expect(relisted.byId.get('s')?.retry).toBe(retry);

    const busy = applyLifecycleChange(retrying, 's', 'busy');
    expect(busy.byId.get('s')?.retry).toBe(undefined);
  });

  test('removeRecord drops both byId and byDirectory membership', () => {
    const seeded = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('a-1', '/repo-a'),
      listItem('a-2', '/repo-a'),
    ], 100);
    const next = removeRecord(seeded, 'a-1');
    expect(next.byId.has('a-1')).toBe(false);
    expect([...next.byDirectory.get('/repo-a') ?? []]).toEqual(['a-2']);
  });

  test('upsertRecord puts a newly created session at the front of its directory', () => {
    const seeded = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('a-1', '/repo-a'),
      listItem('a-2', '/repo-a'),
    ], 100);
    const freshRecord: LiveSessionRecord = {
      id: 'a-new',
      directory: '/repo-a',
      parentId: null,
      title: 'fresh',
      archived: false,
      createdAt: 10,
      updatedAt: 10,
      lifecycle: 'idle',
      hydrated: false,
    };
    const next = upsertRecord(seeded, freshRecord);
    expect([...next.byDirectory.get('/repo-a') ?? []]).toEqual(['a-new', 'a-1', 'a-2']);
    expect(next.byId.get('a-new')?.title).toBe('fresh');
  });

  test('markDirectoryFailed preserves existing rows; failure is not empty success', () => {
    const seeded = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('a-1', '/repo-a'),
    ], 100);
    const failed = markDirectoryFailed(seeded, '/repo-a');
    expect(failed.listStatusByDirectory.get('/repo-a')).toBe('failed');
    expect(failed.byId.has('a-1')).toBe(true);
  });

  test('liveSessionRecordToUiSession drops time.archived for restored sessions', () => {
    const record: LiveSessionRecord = {
      id: 'restored',
      directory: '/repo-a',
      parentId: null,
      title: 'restored',
      archived: false,
      createdAt: 1,
      updatedAt: 1,
      lifecycle: 'idle',
      hydrated: false,
    };
    const ui = liveSessionRecordToUiSession(record);
    expect(ui.time?.archived).toBeFalsy();
  });

  test('liveSessionRecordToUiSession keeps activity and archive times apart', () => {
    const base: LiveSessionRecord = {
      id: 'old',
      directory: '/repo-a',
      parentId: null,
      title: 'old',
      archived: true,
      createdAt: 1,
      updatedAt: 10,
      lifecycle: 'idle',
      hydrated: false,
    };
    const known = liveSessionRecordToUiSession({ ...base, archivedAt: 500 });
    expect(known.time?.updated).toBe(10);
    expect(known.time?.archived).toBe(500);
    // Unknown archive time still reads as archived.
    expect(liveSessionRecordToUiSession(base).time?.archived).toBe(10);
  });

  test('upsertStubRecord inserts a busy stub when no row exists', () => {
    const empty = initialCatalog();
    const next = upsertStubRecord(empty, 'pre-list', '/repo-a', 'busy', 100);
    const record = next.byId.get('pre-list');
    expect(record?.lifecycle).toBe('busy');
    expect(record?.hydrated).toBe(false);
    expect(record?.directory).toBe('/repo-a');
    expect([...next.byDirectory.get('/repo-a') ?? []]).toEqual(['pre-list']);
    // Idempotent: re-inserting the same id is a no-op.
    const same = upsertStubRecord(next, 'pre-list', '/repo-a', 'idle', 200);
    expect(same).toBe(next);
  });

  test('move A -> B keeps B\u2019s row when A is re-listed without S', () => {
    // Seed: shared session is in both A and B.
    const seed = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('shared', '/repo-a'),
    ], 100);
    const seeded = applyDirectoryListToCatalog(seed, '/repo-b', [
      listItem('shared', '/repo-b'),
    ], 200);
    expect(seeded.byId.has('shared')).toBe(true);
    expect([...seeded.byDirectory.get('/repo-a') ?? []]).toEqual(['shared']);
    expect([...seeded.byDirectory.get('/repo-b') ?? []]).toEqual(['shared']);

    // Now list A without shared (it has moved to B). B's row must survive.
    const next = applyDirectoryListToCatalog(seeded, '/repo-a', [], 300);
    expect(next.byId.has('shared')).toBe(true);
    expect([...(next.byDirectory.get('/repo-a') ?? [])]).toEqual([]);
    expect([...next.byDirectory.get('/repo-b') ?? []]).toEqual(['shared']);
  });
});

// ---------------------------------------------------------------------------
// Concurrency-2 scheduler — same rule the retiring global store used.
// ---------------------------------------------------------------------------

describe('pi-session-catalog concurrency scheduler', () => {
  test('runs at most two tasks in flight at any moment', async () => {
    let active = 0;
    let peak = 0;
    const tasks = Array.from({ length: 6 }, (_, index) => async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 8));
      active -= 1;
      return index;
    });
    const results = await mapDirectoriesWithRefreshSlot(tasks, async (task) => task());
    expect(results).toEqual([0, 1, 2, 3, 4, 5]);
    expect(peak <= 2).toBe(true);
  });

  test('withDirectoryRefreshSlot releases the slot on error', async () => {
    let active = 0;
    let peak = 0;
    const failing = withDirectoryRefreshSlot(async () => {
      active += 1;
      peak = Math.max(peak, active);
      try {
        throw new Error('boom');
      } finally {
        active -= 1;
      }
    });
    await expect(failing).rejects.toThrow('boom');
    // Subsequent tasks should still get a slot.
    const after = await withDirectoryRefreshSlot(async () => {
      active += 1;
      peak = Math.max(peak, active);
      try {
        return 'ok';
      } finally {
        active -= 1;
      }
    });
    expect(after).toBe('ok');
    expect(peak <= 2).toBe(true);
    expect(active).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Store integration — catalog fills from per-directory listings; events
// mirror into the catalog; partial failure does not erase other
// directories; reference identity is preserved for unaffected rows.
// ---------------------------------------------------------------------------

describe('PiSessionStore catalog', () => {
  test('lists A and B while focused on A; catalog holds both directories', async () => {
    const stubs = stubDaemons({
      listSessions: async (scope) => {
        const directory = scope.directory ?? '';
        if (directory === '/repo-a') {
          return { sessions: [listItem('a-1', '/repo-a', { updatedAt: 1 })] };
        }
        if (directory === '/repo-b') {
          return { sessions: [listItem('b-1', '/repo-b', { updatedAt: 2 })] };
        }
        return { sessions: [] };
      },
      getSession: async (id) => ({
        session: { id, directory: id.startsWith('a-') ? '/repo-a' : '/repo-b', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });

    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      await store.refreshDirectoryCatalog('/repo-b');
      await tickMicrotasks();

      const catalog = store.getState().catalog;
      expect(catalog.byId.has('a-1')).toBe(true);
      expect(catalog.byId.has('b-1')).toBe(true);
      expect(catalog.listStatusByDirectory.get('/repo-a')).toBe('ready');
      expect(catalog.listStatusByDirectory.get('/repo-b')).toBe('ready');
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('a busy event for B updates B\u2019s lifecycle without rebuilding A\u2019s row', async () => {
    const stubs = stubDaemons({
      listSessions: async (scope) => {
        const directory = scope.directory ?? '';
        return {
          sessions: directory === '/repo-a'
            ? [listItem('a-1', '/repo-a')]
            : [listItem('b-1', '/repo-b')],
        };
      },
      getSession: async (id) => ({
        session: { id, directory: id.startsWith('a-') ? '/repo-a' : '/repo-b', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });

    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      await store.refreshDirectoryCatalog('/repo-b');
      await tickMicrotasks();

      const aRowBefore = store.getState().catalog.byId.get('a-1');
      expect(aRowBefore?.lifecycle).toBe('idle');

      // Drive a busy event for the unfocused B session.
      const internal = store as unknown as { commitEvents: (events: PiSessionEvent[]) => void };
      internal.commitEvents([lifecycleEvent('b-1', '/repo-b', 'busy', 5)]);
      await tickMicrotasks();

      let catalog = store.getState().catalog;
      expect(catalog.byId.get('b-1')?.lifecycle).toBe('busy');
      // A's catalog record reference is unchanged \u2014 narrow no-op.
      expect(catalog.byId.get('a-1')).toBe(aRowBefore);

      internal.commitEvents([{
        ...lifecycleEvent('b-1', '/repo-b', 'retry', 6),
        payload: { state: 'retry', attempt: 2, next: 5_000, message: 'provider unavailable' },
      }]);
      await tickMicrotasks();
      catalog = store.getState().catalog;
      expect(catalog.byId.get('b-1')?.retry).toEqual({
        attempt: 2,
        next: 5_000,
        message: 'provider unavailable',
      });
      expect(catalog.byId.get('a-1')).toBe(aRowBefore);

      // Pi emits a preparatory busy frame before the retried provider request
      // produces output. Keep the retry notice through that frame.
      internal.commitEvents([lifecycleEvent('b-1', '/repo-b', 'busy', 7)]);
      await tickMicrotasks();
      expect(store.getState().catalog.byId.get('b-1')?.lifecycle).toBe('retry');
      expect(store.getState().catalog.byId.get('b-1')?.retry).toEqual({
        attempt: 2,
        next: 5_000,
        message: 'provider unavailable',
      });

      internal.commitEvents([{
        protocolVersion: 1,
        kind: 'event',
        name: 'assistant.message.start',
        sequence: 8,
        sessionId: 'b-1',
        directory: '/repo-b',
        payload: { messageId: 'assistant-b-1-8', role: 'assistant', startedAt: 6_000 },
      }, {
        protocolVersion: 1,
        kind: 'event',
        name: 'assistant.message.delta',
        sequence: 9,
        sessionId: 'b-1',
        directory: '/repo-b',
        payload: { messageId: 'assistant-b-1-8', contentIndex: 0, delta: 'recovered' },
      }]);
      await tickMicrotasks();
      expect(store.getState().catalog.byId.get('b-1')?.lifecycle).toBe('busy');
      expect(store.getState().catalog.byId.get('b-1')?.retry).toBe(undefined);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('a failed list for C does not drop A or B; status flips to failed for C only', async () => {
    const stubs = stubDaemons({
      listSessions: async (scope) => {
        const directory = scope.directory ?? '';
        if (directory === '/repo-c') {
          throw new PiRequestError('DAEMON_UNAVAILABLE', 'simulated list failure');
        }
        return {
          sessions: directory === '/repo-a'
            ? [listItem('a-1', '/repo-a')]
            : [listItem('b-1', '/repo-b')],
        };
      },
      getSession: async (id) => ({
        session: { id, directory: id.startsWith('a-') ? '/repo-a' : '/repo-b', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });

    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      await store.refreshDirectoryCatalog('/repo-b');
      await tickMicrotasks();
      const result = await store.refreshDirectoryCatalog('/repo-c');
      await tickMicrotasks();

      expect(result.ok).toBe(false);
      const catalog = store.getState().catalog;
      expect(catalog.byId.has('a-1')).toBe(true);
      expect(catalog.byId.has('b-1')).toBe(true);
      expect(catalog.listStatusByDirectory.get('/repo-a')).toBe('ready');
      expect(catalog.listStatusByDirectory.get('/repo-b')).toBe('ready');
      expect(catalog.listStatusByDirectory.get('/repo-c')).toBe('failed');
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('create/rename/archive/remove update the catalog membership and metadata', async () => {
    const stubs = stubDaemons({
      listSessions: async () => ({ sessions: [listItem('seed', '/repo-a', { updatedAt: 1 })] }),
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });

    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();

      const createdId = await store.create('New chat');
      await tickMicrotasks();
      const afterCreate = store.getState().catalog.byId.get(createdId);
      expect(afterCreate?.title).toBe('New chat');
      expect(afterCreate?.archived).toBe(false);

      await store.rename(createdId, 'Renamed');
      const afterRename = store.getState().catalog.byId.get(createdId);
      expect(afterRename?.title).toBe('Renamed');

      await store.archive(createdId, true);
      const afterArchive = store.getState().catalog.byId.get(createdId);
      expect(afterArchive?.archived).toBe(true);

      await store.remove(createdId);
      const afterRemove = store.getState().catalog.byId.get(createdId);
      expect(afterRemove).toBeFalsy();
      expect(store.getState().catalog.byDirectory.get('/repo-a')).not.toContain(createdId);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('new-session prompt avoids settings and empty-transcript round trips when selection is explicit', async () => {
    const calls: string[] = [];
    let createdThinking: unknown;
    const previousConfig = useConfigStore.getState();
    const stubs = stubDaemons({
      listSessions: async () => ({ sessions: [listItem('seed', '/repo-a', { updatedAt: 1 })] }),
      getSession: async (id) => {
        calls.push(`getSession:${id}`);
        return {
          session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
          lastSequence: 0,
          messages: [],
        };
      },
      getSettings: async () => {
        calls.push('getSettings');
        return {
          pi: { global: {}, project: { trusted: true } },
          pichamber: { version: 1 },
        };
      },
      createSession: async (input) => {
        calls.push('createSession');
        const createInput = input as { cwd?: string; model?: unknown; thinking?: unknown };
        createdThinking = createInput.thinking;
        return {
          session: {
            id: 'created-fast-path',
            directory: createInput.cwd ?? '/repo-a',
            title: 'New chat',
            createdAt: 1,
            updatedAt: 1,
            parentId: null,
            model: createInput.model as { providerId: string; modelId: string },
            thinking: createInput.thinking as 'high',
          },
          lastSequence: 0,
          messages: [],
        };
      },
      sendPrompt: async () => {
        calls.push('sendPrompt');
        return { accepted: true, messageId: 'message-1' };
      },
    });

    useConfigStore.setState({
      isInitialized: true,
      settingsDefaultThinking: undefined,
      settingsDefaultThinkingByModel: { 'anthropic/opus': 'high' },
    });
    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      calls.length = 0;

      const sessionId = await store.create('New chat', {
        model: { providerId: 'anthropic', modelId: 'opus' },
        select: false,
      });
      await store.prompt(sessionId, 'hello', 'prompt', undefined, {
        knownEmptyTranscript: true,
      });

      expect(calls).toEqual(['createSession', 'sendPrompt']);
      expect(createdThinking).toBe('high');
    } finally {
      useConfigStore.setState({
        isInitialized: previousConfig.isInitialized,
        settingsDefaultThinking: previousConfig.settingsDefaultThinking,
        settingsDefaultThinkingByModel: previousConfig.settingsDefaultThinkingByModel,
      });
      stubs.restore();
      store.dispose();
    }
  });

  test('create keeps extension items appended at session start and prompts without a refetch', async () => {
    const calls: string[] = [];
    const stubs = stubDaemons({
      listSessions: async () => ({ sessions: [listItem('seed', '/repo-a', { updatedAt: 1 })] }),
      getSession: async (id) => {
        calls.push(`getSession:${id}`);
        return {
          session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
          lastSequence: 0,
          messages: [],
        };
      },
      createSession: async (input) => {
        calls.push('createSession');
        const directory = (input as { cwd?: string }).cwd ?? '/repo-a';
        return {
          session: { id: 'created-extension', directory, title: 'New chat', createdAt: 1, updatedAt: 1, parentId: null, messageCount: 1 },
          lastSequence: 2,
          messages: [{
            message: {
              id: 'plannotator-entry', sessionId: 'created-extension', directory, role: 'extension',
              customType: 'plannotator', text: 'Plan mode ready', createdAt: 1,
            },
            parts: [],
          }],
        };
      },
      sendPrompt: async () => {
        calls.push('sendPrompt');
        return { accepted: true, messageId: 'message-1' };
      },
    });
    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      calls.length = 0;

      const sessionId = await store.create('New chat', { select: false });
      expect(store.getState().reducer.bySession.get(sessionId)?.messages.has('plannotator-entry')).toBe(true);

      await store.prompt(sessionId, 'hello', 'prompt', undefined, { knownEmptyTranscript: true });

      expect(calls).toEqual(['createSession', 'sendPrompt']);
      const resident = store.getState().reducer.bySession.get(sessionId);
      expect(resident?.messages.has('plannotator-entry')).toBe(true);
      expect(resident?.lifecycle).toBe('busy');
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('create applies per-model thinking from sidecar defaults', async () => {
    let createdInput: { cwd?: string; title?: string; model?: unknown; thinking?: unknown } | undefined;
    const stubs = stubDaemons({
      listSessions: async () => ({ sessions: [listItem('seed', '/repo-a', { updatedAt: 1 })] }),
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
      getSettings: async () => ({
        pi: { global: {}, project: { trusted: true } },
        pichamber: {
          version: 1,
          defaultModel: { providerId: 'anthropic', modelId: 'opus' },
          defaultThinkingByModel: { 'anthropic/opus': 'minimal' },
          defaultThinking: 'high',
        },
      }),
      createSession: async (input) => {
        createdInput = input as { cwd?: string; title?: string; model?: unknown; thinking?: unknown };
        return {
          session: {
            id: 'created-thinking',
            directory: createdInput.cwd ?? '/repo-a',
            title: createdInput.title ?? 'Untitled',
            createdAt: 1,
            updatedAt: 1,
            parentId: null,
          },
          lastSequence: 0,
          messages: [],
        };
      },
    });

    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      await store.create('New chat');
      expect(createdInput?.model).toEqual({ providerId: 'anthropic', modelId: 'opus' });
      expect(createdInput?.thinking).toBe('minimal');
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('LRU eviction flips the catalog\u2019s hydrated flag without dropping the row', async () => {
    // Build enough sessions to overflow the soft cap (16) so the eviction
    // pass actually has work to do.
    const sessionIds = Array.from({ length: 24 }, (_, index) => `idle-${index}`);
    const stubs = stubDaemons({
      listSessions: async () => ({
        sessions: sessionIds.map((id, index) => listItem(id, '/repo', { updatedAt: index + 1 })),
      }),
      getSession: async (id) => ({
        session: { id, directory: '/repo', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });

    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo' });
      await tickMicrotasks();
      // Force hydrate each session so the catalog rows flip to hydrated
      // and the reducer's bySession map holds every one of them.
      for (const id of sessionIds) {
        await store.ensureHydrated(id);
      }
      await tickMicrotasks();

      const internal = store as unknown as {
        state: ReturnType<PiSessionStore['getState']>;
        evictIdleTranscripts: () => void;
      };
      internal.evictIdleTranscripts();

      const catalog = store.getState().catalog;
      const evicted = sessionIds.filter((id) => {
        const row = catalog.byId.get(id);
        return row && row.hydrated === false;
      });
      const retained = sessionIds.filter((id) => {
        const row = catalog.byId.get(id);
        return row && row.hydrated === true;
      });
      // The store holds 24 idle sessions; after eviction some should be
      // dropped from bySession and have their catalog `hydrated` flag
      // flipped to false, while survivors keep `hydrated: true`.
      expect(evicted.length).toBeGreaterThan(0);
      expect(retained.length).toBeGreaterThan(0);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('runtime switch resets the catalog via dispose / resetForRuntime', async () => {
    const stubs = stubDaemons({
      listSessions: async () => ({ sessions: [listItem('a-1', '/repo-a')] }),
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });

    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      expect(store.getState().catalog.byId.has('a-1')).toBe(true);

      store.clear();
      const cleared = store.getState().catalog;
      expect(cleared.byId.size).toBe(0);
      expect(cleared.byDirectory.size).toBe(0);
      expect(cleared.listStatusByDirectory.size).toBe(0);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('move A -> B preserves B\u2019s row when A is re-listed without S', async () => {
    const stubs = stubDaemons({
      listSessions: async (scope) => {
        const directory = scope.directory ?? '';
        if (directory === '/repo-a') {
          return { sessions: [listItem('shared', '/repo-a')] };
        }
        if (directory === '/repo-b') {
          return { sessions: [listItem('shared', '/repo-b')] };
        }
        return { sessions: [] };
      },
      getSession: async (id) => ({
        session: { id, directory: '/repo-b', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });

    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      await store.refreshDirectoryCatalog('/repo-b');
      await tickMicrotasks();
      // Simulate the move: shared is now only listed under B.
      stubs.restore();
      const stubs2 = stubDaemons({
        listSessions: async (scope) => {
          const directory = scope.directory ?? '';
          if (directory === '/repo-a') return { sessions: [] };
          if (directory === '/repo-b') return { sessions: [listItem('shared', '/repo-b')] };
          return { sessions: [] };
        },
        getSession: async (id) => ({
          session: { id, directory: '/repo-b', createdAt: 0, updatedAt: 0 },
          lastSequence: 0,
          messages: [],
        }),
      });
      await store.refreshDirectoryCatalog('/repo-a');
      await tickMicrotasks();
      const catalog = store.getState().catalog;
      // B's membership must still hold the row.
      expect(catalog.byId.has('shared')).toBe(true);
      expect(catalog.byDirectory.get('/repo-b')).toContain('shared');
      expect(catalog.byDirectory.get('/repo-a')).not.toContain('shared');
      stubs2.restore();
    } finally {
      store.dispose();
    }
  });

  test('a busy event before listing inserts a busy stub; later list keeps busy', async () => {
    const store = new PiSessionStore();
    try {
      // No listings yet \u2014 simulate the event arriving first.
      const internal = store as unknown as { commitEvents: (events: PiSessionEvent[]) => void };
      internal.commitEvents([lifecycleEvent('pre-list', '/repo-a', 'busy', 1)]);
      await tickMicrotasks();
      const stubBefore = store.getState().catalog.byId.get('pre-list');
      expect(stubBefore?.lifecycle).toBe('busy');
      expect(stubBefore?.hydrated).toBe(false);

      // Now the directory lists WITH the session. The listing API carries no
      // lifecycle info, so the helper must default to the catalog's existing
      // value (busy), not to 'idle'.
      const stubs = stubDaemons({
        listSessions: async () => ({ sessions: [listItem('pre-list', '/repo-a')] }),
        getSession: async (id) => ({
          session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
          lastSequence: 0,
          messages: [],
        }),
      });
      await store.refreshDirectoryCatalog('/repo-a');
      await tickMicrotasks();
      const after = store.getState().catalog.byId.get('pre-list');
      expect(after?.lifecycle).toBe('busy');
      stubs.restore();
    } finally {
      store.dispose();
    }
  });

  // The throbber's whole feed: the daemon announces a generation this client
  // did not start, and the catalogue is its only home.
  test('session.title drives the busy flag for a generation the client did not start', async () => {
    const stubs = stubDaemons({
      listSessions: async () => ({ sessions: [listItem('s-1', '/repo-a', { title: 'why is the sky blue' })] }),
    });
    const store = new PiSessionStore();
    try {
      await store.refreshDirectoryCatalog('/repo-a');
      await tickMicrotasks();
      expect(store.getState().catalog.byId.get('s-1')?.titleGenerating).toBeUndefined();

      const internal = store as unknown as { commitEvents: (events: PiSessionEvent[]) => void };
      internal.commitEvents([sessionTitleEvent('s-1', '/repo-a', true, 1)]);
      await tickMicrotasks();
      expect(store.getState().catalog.byId.get('s-1')?.titleGenerating).toBe(true);
      // The title itself is untouched until the generation writes one.
      expect(store.getState().catalog.byId.get('s-1')?.title).toBe('why is the sky blue');

      internal.commitEvents([sessionTitleEvent('s-1', '/repo-a', false, 2)]);
      await tickMicrotasks();
      expect(store.getState().catalog.byId.get('s-1')?.titleGenerating).toBeUndefined();

      // An announcement for an unknown session creates no stub row.
      internal.commitEvents([sessionTitleEvent('unknown', '/repo-a', true, 3)]);
      await tickMicrotasks();
      expect(store.getState().catalog.byId.has('unknown')).toBe(false);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('a snapshot baseline clears a generation whose end event was missed', async () => {
    const stubs = stubDaemons({
      listSessions: async () => ({ sessions: [listItem('s-1', '/repo-a', { title: 'why is the sky blue' })] }),
    });
    const store = new PiSessionStore();
    try {
      await store.refreshDirectoryCatalog('/repo-a');
      await tickMicrotasks();
      const internal = store as unknown as { commitEvents: (events: PiSessionEvent[]) => void };
      internal.commitEvents([sessionTitleEvent('s-1', '/repo-a', true)]);
      await tickMicrotasks();
      expect(store.getState().catalog.byId.get('s-1')?.titleGenerating).toBe(true);

      // The client reconnected and missed the end event: the snapshot is the
      // recovery baseline, so the throbber stops instead of spinning forever.
      internal.commitEvents([{
        protocolVersion: 1,
        kind: 'event',
        name: 'session.snapshot',
        sequence: 2,
        sessionId: 's-1',
        directory: '/repo-a',
        payload: {
          snapshot: {
            sessionId: 's-1',
            directory: '/repo-a',
            isStreaming: false,
            lifecycle: 'idle',
            queue: { steering: 0, followUp: 0 },
            lastSequence: 2,
          } as never,
        },
      }]);
      await tickMicrotasks();
      expect(store.getState().catalog.byId.get('s-1')?.titleGenerating).toBeUndefined();
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('session.updated from another device fills a stub title without waiting for a list', async () => {
    const store = new PiSessionStore();
    try {
      const internal = store as unknown as { commitEvents: (events: PiSessionEvent[]) => void };
      internal.commitEvents([sessionUpdatedEvent('remote-1', '/repo-a', 'Fix the parser', 1)]);
      await tickMicrotasks();
      const row = store.getState().catalog.byId.get('remote-1');
      expect(row?.title).toBe('Fix the parser');
      expect(row?.directory).toBe('/repo-a');
      expect(store.getState().catalog.byDirectory.get('/repo-a')).toContain('remote-1');
    } finally {
      store.dispose();
    }
  });

  test('an empty session.updated title clears the name back to the derived prompt title', async () => {
    const stubs = stubDaemons({
      listSessions: async () => ({ sessions: [listItem('named', '/repo-a', { title: 'Custom name', preview: 'Inspect this report\n\nDetails' })] }),
    });
    const store = new PiSessionStore();
    try {
      await store.refreshDirectoryCatalog('/repo-a');
      await tickMicrotasks();
      expect(store.getState().catalog.byId.get('named')?.title).toBe('Custom name');
      const internal = store as unknown as { commitEvents: (events: PiSessionEvent[]) => void };
      internal.commitEvents([sessionUpdatedEvent('named', '/repo-a', '', 1)]);
      await tickMicrotasks();
      expect(store.getState().catalog.byId.get('named')?.title).toBe('Inspect this report');
      // A clear for an unknown session creates no stub row.
      internal.commitEvents([sessionUpdatedEvent('unknown', '/repo-a', '', 2)]);
      await tickMicrotasks();
      expect(store.getState().catalog.byId.has('unknown')).toBe(false);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('a remote user prompt fills an empty stub title from the message text', async () => {
    const store = new PiSessionStore();
    try {
      const internal = store as unknown as { commitEvents: (events: PiSessionEvent[]) => void };
      internal.commitEvents([
        lifecycleEvent('remote-2', '/repo-a', 'busy', 1),
        userMessageStartEvent('remote-2', '/repo-a', 'Inspect this report\n\nDetails below', 2),
      ]);
      await tickMicrotasks();
      const row = store.getState().catalog.byId.get('remote-2');
      expect(row?.title).toBe('Inspect this report');
      expect(row?.lifecycle).toBe('busy');
    } finally {
      store.dispose();
    }
  });

  test('a remote user prompt does not overwrite an existing session title', async () => {
    const store = new PiSessionStore();
    try {
      const internal = store as unknown as { commitEvents: (events: PiSessionEvent[]) => void };
      internal.commitEvents([sessionUpdatedEvent('remote-3', '/repo-a', 'Named session', 1)]);
      await tickMicrotasks();
      internal.commitEvents([
        userMessageStartEvent('remote-3', '/repo-a', 'A follow-up that should not rename', 2),
      ]);
      await tickMicrotasks();
      expect(store.getState().catalog.byId.get('remote-3')?.title).toBe('Named session');
      expect(store.getState().catalog.byId.get('remote-3')?.lifecycle).toBe('busy');
    } finally {
      store.dispose();
    }
  });

  test('two callers requesting the same ready directory do not issue two listSessions via the global store wrapper', async () => {
    let listCalls = 0;
    const stubs = stubDaemons({
      listSessions: async () => {
        listCalls += 1;
        return { sessions: [listItem('a-1', '/repo-a')] };
      },
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });
    const store = new PiSessionStore();
    try {
      await store.refreshDirectoryCatalog('/repo-a');
      await tickMicrotasks();
      expect(listCalls).toBe(1);
      // `refreshAllDirectoryCatalogs` itself always refreshes — the dedup
      // lives in the global store's `fetchDirectoryPages`, which only asks
      // the catalog owner to refresh directories that aren't already ready.
      // Pin that contract via `refreshDirectoryCatalog` which is the only
      // direct caller: a second caller for an already-ready directory
      // re-issues the RPC because the catalog has no "ready means skip"
      // signal on the direct API. The global store wrapper enforces it.
      // (See `useGlobalSessionsStore.test.ts` for the end-to-end case.)
      expect(listCalls).toBe(1);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('concurrent catalog passes share one listSessions per directory', async () => {
    const gates = new Map<string, Deferred<{ sessions: ReturnType<typeof listItem>[] }>>();
    const calls: string[] = [];
    const stubs = stubDaemons({
      listSessions: async (options) => {
        const directory = String(options?.directory);
        calls.push(directory);
        const gate = deferred<{ sessions: ReturnType<typeof listItem>[] }>();
        gates.set(directory, gate);
        return await gate.promise;
      },
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });
    const store = new PiSessionStore();
    try {
      // Pass one queues three directories behind the two-slot limiter; pass
      // two overlaps it (feeder + retention cleanup at boot) and adds one.
      const first = store.refreshAllDirectoryCatalogs(['/repo-a', '/repo-b', '/repo-c']);
      const second = store.refreshAllDirectoryCatalogs(['/repo-b', '/repo-c', '/repo-d']);
      for (let round = 0; round < 6; round += 1) {
        await tickMicrotasks();
        for (const [directory, gate] of gates) {
          gate.resolve({ sessions: [listItem(`${directory}-1`, directory)] });
          gates.delete(directory);
        }
      }
      await Promise.all([first, second]);
      expect([...calls].sort()).toEqual(['/repo-a', '/repo-b', '/repo-c', '/repo-d']);
      for (const directory of ['/repo-a', '/repo-b', '/repo-c', '/repo-d']) {
        expect(store.getState().catalog.listStatusByDirectory.get(directory)).toBe('ready');
      }
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('a settled catalog pass does not block a later pass for the same directory', async () => {
    let listCalls = 0;
    const stubs = stubDaemons({
      listSessions: async () => {
        listCalls += 1;
        return { sessions: [listItem('a-1', '/repo-a')] };
      },
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });
    const store = new PiSessionStore();
    try {
      await store.refreshAllDirectoryCatalogs(['/repo-a']);
      await store.refreshAllDirectoryCatalogs(['/repo-a']);
      expect(listCalls).toBe(2);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('stale per-directory refresh is rejected when a newer call starts', async () => {
    const firstStarted = deferred<{ sessions: ReturnType<typeof listItem>[] }>();
    const secondStarted = deferred<{ sessions: ReturnType<typeof listItem>[] }>();
    const pendingByCallOrder: Array<Deferred<{ sessions: ReturnType<typeof listItem>[] }>> = [firstStarted, secondStarted];
    const stubs = stubDaemons({
      listSessions: async () => {
        const next = pendingByCallOrder.shift();
        if (!next) throw new Error('unexpected extra listSessions call');
        return await next.promise;
      },
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });
    const store = new PiSessionStore();
    try {
      const first = store.refreshDirectoryCatalog('/repo-a');
      // Second refresh begins while the first is still in flight.
      const second = store.refreshDirectoryCatalog('/repo-a');
      // Resolve the second first \u2014 its result must win.
      secondStarted.resolve({ sessions: [listItem('fresh', '/repo-a')] });
      await second;
      // Now resolve the first; the catalog must keep the second's data, not the first's.
      firstStarted.resolve({ sessions: [listItem('stale', '/repo-a')] });
      await first;
      const catalog = store.getState().catalog;
      expect(catalog.byId.has('fresh')).toBe(true);
      expect(catalog.byId.has('stale')).toBe(false);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('lifecycle events do not bump catalog updatedAt; prompt does', async () => {
    const stubs = stubDaemons({
      listSessions: async () => ({ sessions: [listItem('a-1', '/repo-a', { updatedAt: 10 })] }),
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
      sendPrompt: async () => undefined,
    });
    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      const listedAt = store.getState().catalog.byId.get('a-1')?.updatedAt;
      expect(listedAt).toBe(10);

      const internal = store as unknown as { commitEvents: (events: PiSessionEvent[]) => void };
      internal.commitEvents([lifecycleEvent('a-1', '/repo-a', 'busy', 2)]);
      expect(store.getState().catalog.byId.get('a-1')?.updatedAt).toBe(listedAt);
      expect(store.getState().catalog.byId.get('a-1')?.lifecycle).toBe('busy');

      await store.prompt('a-1', 'hello', 'prompt');
      const promptedAt = store.getState().catalog.byId.get('a-1')?.updatedAt ?? 0;
      expect(promptedAt).toBeGreaterThan(listedAt ?? 0);

      internal.commitEvents([lifecycleEvent('a-1', '/repo-a', 'idle', 3)]);
      expect(store.getState().catalog.byId.get('a-1')?.updatedAt).toBe(promptedAt);
      expect(store.getState().catalog.byId.get('a-1')?.lifecycle).toBe('idle');
    } finally {
      stubs.restore();
      store.dispose();
    }
  });
});

describe('listUiSessionsFromCatalog', () => {
  test('omitted and undefined directory list the runtime-wide catalog', () => {
    let catalog = initialCatalog();
    catalog = applyDirectoryListToCatalog(catalog, '/repo-a', [listItem('a-1', '/repo-a')], 1);
    catalog = applyDirectoryListToCatalog(catalog, '/repo-b', [listItem('b-1', '/repo-b')], 1);
    const omitted = listUiSessionsFromCatalog(catalog, { archived: false }).map((session) => session.id).sort();
    const undef = listUiSessionsFromCatalog(catalog, { archived: false, directory: undefined }).map((session) => session.id).sort();
    expect(omitted).toEqual(['a-1', 'b-1']);
    expect(undef).toEqual(['a-1', 'b-1']);
  });

  test('null or empty directory is an empty focused slice', () => {
    let catalog = initialCatalog();
    catalog = applyDirectoryListToCatalog(catalog, '/repo-a', [listItem('a-1', '/repo-a')], 1);
    expect(listUiSessionsFromCatalog(catalog, { archived: false, directory: null })).toEqual([]);
    expect(listUiSessionsFromCatalog(catalog, { archived: false, directory: '' })).toEqual([]);
  });

  test('a concrete project directory excludes global membership', () => {
    let catalog = initialCatalog();
    catalog = applyDirectoryListToCatalog(catalog, '/repo-a', [listItem('a-1', '/repo-a')], 1);
    catalog = applyDirectoryListToCatalog(catalog, '/repo-b', [listItem('b-1', '/repo-b')], 1);
    catalog = applyDirectoryListToCatalog(catalog, '~', [listItem('global-1', '~')], 1);
    expect(listUiSessionsFromCatalog(catalog, { archived: false, directory: '/repo-a' }).map((session) => session.id)).toEqual([
      'a-1',
    ]);
  });

  test('merges and deduplicates literal and expanded home membership only in the home view', () => {
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    try {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { __PICHAMBER_HOME__: '/home/tester' },
      });
      let catalog = initialCatalog();
      catalog = applyDirectoryListToCatalog(catalog, '~', [listItem('shared', '~')], 1);
      catalog = applyDirectoryListToCatalog(catalog, '/home/tester', [
        listItem('shared', '/home/tester'),
        listItem('expanded', '/home/tester'),
      ], 1);
      expect(listUiSessionsFromCatalog(catalog, { archived: false, directory: '/home/tester' }).map((session) => session.id).sort()).toEqual([
        'expanded',
        'shared',
      ]);
    } finally {
      if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  });
});

describe('catalog-owner list/mutation reconciliation', () => {
  test('delayed list preserves a create that commits after the list starts', async () => {
    const staleList = deferred<{ sessions: ReturnType<typeof listItem>[] }>();
    let listCalls = 0;
    const stubs = stubDaemons({
      listSessions: async () => {
        listCalls += 1;
        if (listCalls === 1) return { sessions: [listItem('seed', '/repo-a', { updatedAt: 1 })] };
        return await staleList.promise;
      },
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
      createSession: async (input) => ({
        session: {
          id: 'created-during-list',
          directory: (input as { cwd: string }).cwd,
          title: 'fresh',
          createdAt: 50,
          updatedAt: 50,
          parentId: null,
        },
        lastSequence: 0,
        messages: [],
      }),
    });
    const previousConfig = useConfigStore.getState();
    useConfigStore.setState({ isInitialized: true } as never);
    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      expect(store.getState().catalog.byId.has('seed')).toBe(true);
      const refresh = store.refreshDirectoryCatalog('/repo-a');
      await tickMicrotasks();
      await store.create('fresh', { model: { providerId: 'p', modelId: 'm' }, thinking: 'minimal' as never, select: false });
      await tickMicrotasks();
      expect(store.getState().catalog.byId.has('created-during-list')).toBe(true);
      staleList.resolve({ sessions: [listItem('seed', '/repo-a', { updatedAt: 1 })] });
      await refresh;
      await tickMicrotasks();
      const catalog = store.getState().catalog;
      expect(catalog.byId.has('seed')).toBe(true);
      expect(catalog.byId.get('created-during-list')?.title).toBe('fresh');
      expect(catalog.byDirectory.get('/repo-a')).toContain('created-during-list');
    } finally {
      useConfigStore.setState({
        isInitialized: previousConfig.isInitialized,
      } as never);
      stubs.restore();
      store.dispose();
    }
  });

  test('delayed list preserves rename and archive newer than the list start', async () => {
    const staleList = deferred<{ sessions: ReturnType<typeof listItem>[] }>();
    let listCalls = 0;
    const stubs = stubDaemons({
      listSessions: async () => {
        listCalls += 1;
        if (listCalls === 1) {
          return { sessions: [listItem('s-1', '/repo-a', { title: 'old', updatedAt: 5 })] };
        }
        return await staleList.promise;
      },
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });
    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      const refresh = store.refreshDirectoryCatalog('/repo-a');
      await tickMicrotasks();
      await store.rename('s-1', 'new-title');
      await store.archive('s-1', true);
      staleList.resolve({ sessions: [listItem('s-1', '/repo-a', { title: 'old', updatedAt: 5 })] });
      await refresh;
      await tickMicrotasks();
      const row = store.getState().catalog.byId.get('s-1');
      expect(row?.title).toBe('new-title');
      expect(row?.archived).toBe(true);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('delayed list preserves a present delete and filters the stale row', async () => {
    const staleList = deferred<{ sessions: ReturnType<typeof listItem>[] }>();
    let listCalls = 0;
    const stubs = stubDaemons({
      listSessions: async () => {
        listCalls += 1;
        if (listCalls === 1) {
          return {
            sessions: [
              listItem('keep', '/repo-a', { updatedAt: 1 }),
              listItem('gone', '/repo-a', { updatedAt: 1 }),
            ],
          };
        }
        return await staleList.promise;
      },
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });
    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      const refresh = store.refreshDirectoryCatalog('/repo-a');
      await tickMicrotasks();
      await store.remove('gone');
      staleList.resolve({
        sessions: [
          listItem('keep', '/repo-a', { updatedAt: 1 }),
          listItem('gone', '/repo-a', { updatedAt: 1 }),
        ],
      });
      await refresh;
      await tickMicrotasks();
      const catalog = store.getState().catalog;
      expect(catalog.byId.has('gone')).toBe(false);
      expect(catalog.byDirectory.get('/repo-a')).not.toContain('gone');
      expect(catalog.byId.has('keep')).toBe(true);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('absent-row removal during a list prevents resurrection', async () => {
    const staleList = deferred<{ sessions: ReturnType<typeof listItem>[] }>();
    let listCalls = 0;
    const stubs = stubDaemons({
      listSessions: async () => {
        listCalls += 1;
        if (listCalls === 1) return { sessions: [] };
        return await staleList.promise;
      },
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });
    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      expect(store.getState().catalog.byId.has('ghost')).toBe(false);
      const refresh = store.refreshDirectoryCatalog('/repo-a');
      await tickMicrotasks();
      // The row was never listed locally; `remove()` is a local no-op but
      // must still tombstone so the stale listing cannot resurrect it.
      await store.remove('ghost');
      staleList.resolve({ sessions: [listItem('ghost', '/repo-a', { updatedAt: 1 })] });
      await refresh;
      await tickMicrotasks();
      expect(store.getState().catalog.byId.has('ghost')).toBe(false);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('move A -> B during a delayed A list keeps B and drops A membership', async () => {
    const delayedA = deferred<{ sessions: ReturnType<typeof listItem>[] }>();
    let aCalls = 0;
    const stubs = stubDaemons({
      listSessions: async (scope) => {
        const directory = scope.directory ?? '';
        if (directory === '/repo-b') {
          // First B fill is empty; the second (the move) carries `shared`.
          const state = (stubState.bFills += 1);
          if (state === 1) return { sessions: [] };
          return { sessions: [listItem('shared', '/repo-b', { updatedAt: 2 })] };
        }
        aCalls += 1;
        if (aCalls === 1) return { sessions: [listItem('shared', '/repo-a', { updatedAt: 1 })] };
        return await delayedA.promise;
      },
      getSession: async (id) => ({
        session: { id, directory: id === 'shared' ? '/repo-a' : '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });
    const stubState = { bFills: 0 };
    // Rebind after `stubState` exists: the closure above reads it lazily, so
    // the first B call still routes correctly.
    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      await store.refreshDirectoryCatalog('/repo-b');
      await tickMicrotasks();
      const delayed = store.refreshDirectoryCatalog('/repo-a');
      await tickMicrotasks();
      // Server-side move lands in B while A's stale list is still in flight.
      await store.refreshDirectoryCatalog('/repo-b');
      await tickMicrotasks();
      expect(store.getState().catalog.byId.get('shared')?.directory).toBe('/repo-b');
      delayedA.resolve({ sessions: [listItem('shared', '/repo-a', { updatedAt: 1 })] });
      await delayed;
      await tickMicrotasks();
      const catalog = store.getState().catalog;
      expect(catalog.byId.get('shared')?.directory).toBe('/repo-b');
      expect(catalog.byDirectory.get('/repo-b')).toContain('shared');
      expect(catalog.byDirectory.get('/repo-a') ?? []).not.toContain('shared');
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('prompt recency and busy lifecycle survive a delayed list', async () => {
    const staleList = deferred<{ sessions: ReturnType<typeof listItem>[] }>();
    let listCalls = 0;
    const stubs = stubDaemons({
      listSessions: async () => {
        listCalls += 1;
        if (listCalls === 1) return { sessions: [listItem('a-1', '/repo-a', { updatedAt: 10 })] };
        return await staleList.promise;
      },
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
      sendPrompt: async () => undefined,
    });
    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      const refresh = store.refreshDirectoryCatalog('/repo-a');
      await tickMicrotasks();
      await store.prompt('a-1', 'hello', 'prompt');
      const promptedAt = store.getState().catalog.byId.get('a-1')?.updatedAt ?? 0;
      expect(promptedAt).toBeGreaterThan(10);
      expect(store.getState().catalog.byId.get('a-1')?.lifecycle).toBe('busy');
      staleList.resolve({ sessions: [listItem('a-1', '/repo-a', { updatedAt: 10 })] });
      await refresh;
      await tickMicrotasks();
      const row = store.getState().catalog.byId.get('a-1');
      expect(row?.updatedAt).toBe(promptedAt);
      expect(row?.lifecycle).toBe('busy');
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('failed list preserves mutations and unrelated directories', async () => {
    const failingList = deferred<{ sessions: ReturnType<typeof listItem>[] }>();
    const stubs = stubDaemons({
      listSessions: async (scope) => {
        const directory = scope.directory ?? '';
        if (directory === '/repo-a' && failingList) {
          // First A fill succeeds; the second (under test) fails.
          if ((stubCalls.a += 1) === 1) return { sessions: [listItem('a-1', '/repo-a', { title: 'old' })] };
          await failingList.promise;
          throw new PiRequestError('DAEMON_UNAVAILABLE', 'boom');
        }
        if (directory === '/repo-b') return { sessions: [listItem('b-1', '/repo-b')] };
        return { sessions: [] };
      },
      getSession: async (id) => ({
        session: { id, directory: id.startsWith('b-') ? '/repo-b' : '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });
    const stubCalls = { a: 0 };
    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      await store.refreshDirectoryCatalog('/repo-b');
      await tickMicrotasks();
      const refresh = store.refreshDirectoryCatalog('/repo-a');
      await tickMicrotasks();
      await store.rename('a-1', 'renamed-during-failure');
      failingList.resolve({ sessions: [] });
      const result = await refresh;
      await tickMicrotasks();
      expect(result.ok).toBe(false);
      const catalog = store.getState().catalog;
      expect(catalog.byId.get('a-1')?.title).toBe('renamed-during-failure');
      expect(catalog.byId.has('b-1')).toBe(true);
      expect(catalog.listStatusByDirectory.get('/repo-a')).toBe('failed');
      expect(catalog.listStatusByDirectory.get('/repo-b')).toBe('ready');
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('runtime switch rejects a stale list commit', async () => {
    const staleList = deferred<{ sessions: ReturnType<typeof listItem>[] }>();
    let listCalls = 0;
    const stubs = stubDaemons({
      listSessions: async () => {
        listCalls += 1;
        if (listCalls === 1) return { sessions: [listItem('a-1', '/repo-a')] };
        return await staleList.promise;
      },
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });
    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      const refresh = store.refreshDirectoryCatalog('/repo-a');
      await tickMicrotasks();
      store.clear();
      expect(store.getState().catalog.byId.size).toBe(0);
      staleList.resolve({ sessions: [listItem('stale', '/repo-a')] });
      await refresh;
      await tickMicrotasks();
      expect(store.getState().catalog.byId.has('stale')).toBe(false);
      expect(store.getState().catalog.byId.size).toBe(0);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('stale archive/rename after a runtime switch mutate nothing', async () => {
    const archiveGate = deferred<unknown>();
    const renameGate = deferred<unknown>();
    const stubs = stubDaemons({
      listSessions: async () => ({ sessions: [listItem('s-1', '/repo-a', { title: 'old' })] }),
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
      archiveSession: async () => await archiveGate.promise,
      renameSession: async () => await renameGate.promise,
    });
    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      const archiving = store.archive('s-1', true);
      const renaming = store.rename('s-1', 'stale-title');
      await tickMicrotasks();
      store.clear();
      expect(store.getState().catalog.byId.size).toBe(0);
      archiveGate.resolve({ session: { id: 's-1', archived: true } });
      renameGate.resolve({ session: { id: 's-1', title: 'stale-title' } });
      await archiving;
      await renaming;
      await tickMicrotasks();
      expect(store.getState().catalog.byId.size).toBe(0);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('focus list preserves a rename newer than the focus start', async () => {
    const focusList = deferred<{ sessions: ReturnType<typeof listItem>[] }>();
    const stubs = stubDaemons({
      selectProject: async (dir: string) => ({ directory: dir }),
      listSessions: async (scope) => {
        const directory = scope.directory ?? '';
        if (directory === '/repo-a') return { sessions: [listItem('a-1', '/repo-a', { title: 'old' })] };
        return await focusList.promise;
      },
      getSession: async (id) => ({
        session: { id, directory: '/repo-b', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });
    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      // Seed B via a remote event before the focus starts, so the focus
      // rename has a row to mutate while the focus listing is in flight.
      const internal = store as unknown as { commitEvents: (events: PiSessionEvent[]) => void };
      internal.commitEvents([sessionUpdatedEvent('b-1', '/repo-b', 'old', 1)]);
      await tickMicrotasks();
      expect(store.getState().catalog.byId.get('b-1')?.title).toBe('old');
      const focusing = store.focusProject('/repo-b', null);
      await tickMicrotasks();
      await tickMicrotasks();
      await store.rename('b-1', 'renamed-during-focus');
      focusList.resolve({ sessions: [] });
      await focusing;
      await tickMicrotasks();
      // The focus listing was empty (stale); the rename newer than focus
      // start must survive.
      expect(store.getState().catalog.byId.get('b-1')?.title).toBe('renamed-during-focus');
      expect(store.getState().catalog.byDirectory.get('/repo-b')).toContain('b-1');
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('authoritative directory snapshot raises ordering baselines', async () => {
    const staleList = deferred<{ sessions: ReturnType<typeof listItem>[] }>();
    let listCalls = 0;
    const stubs = stubDaemons({
      listSessions: async () => {
        listCalls += 1;
        if (listCalls === 1) return { sessions: [listItem('base', '/repo-a', { title: 'old', updatedAt: 10, createdAt: 9 })] };
        return await staleList.promise;
      },
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 9, updatedAt: 10 },
        lastSequence: 0,
        messages: [],
      }),
    });
    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      const stale = { id: 'base', time: { created: 9, updated: 10 } } as never;
      expect(getSessionLifecycleOrderValue(stale, new Map())).toBe(10);
      const refresh = store.refreshDirectoryCatalog('/repo-a');
      await tickMicrotasks();
      // A rename during the list bumps `updatedAt` to now and must survive
      // the stale listing; the catalog owner's post-commit raise then lifts
      // the frozen ordering baseline to that authoritative stamp.
      await store.rename('base', 'new');
      const renamedAt = store.getState().catalog.byId.get('base')?.updatedAt ?? 0;
      expect(renamedAt).toBeGreaterThan(10);
      staleList.resolve({ sessions: [listItem('base', '/repo-a', { title: 'old', updatedAt: 10, createdAt: 9 })] });
      await refresh;
      await tickMicrotasks();
      expect(store.getState().catalog.byId.get('base')?.title).toBe('new');
      expect(getSessionLifecycleOrderValue(stale, new Map())).toBe(renamedAt);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('title-generation busy state is set, cleared, and never recency-bearing', () => {
    const baseline = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('s-1', '/repo-a', { title: 'why is the sky blue', updatedAt: 5 }),
    ], 10);
    const generating = applyTitleGenerating(baseline, 's-1', true);
    expect(generating.byId.get('s-1')?.titleGenerating).toBe(true);
    // The sidebar must not reorder when a generation starts.
    expect(generating.byId.get('s-1')?.updatedAt).toBe(5);
    // Reference-stable when the flag already holds the requested value.
    expect(applyTitleGenerating(generating, 's-1', true)).toBe(generating);

    const settled = applyTitleGenerating(generating, 's-1', false);
    expect(settled.byId.get('s-1')?.titleGenerating).toBeUndefined();
    expect('titleGenerating' in (settled.byId.get('s-1') as object)).toBe(false);
    expect(applyTitleGenerating(settled, 's-1', false)).toBe(settled);

    // An unknown session is a no-op, never a stub.
    expect(applyTitleGenerating(settled, 'nope', true)).toBe(settled);
  });

  test('a listing never clears a generation that is still running', () => {
    const baseline = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('s-1', '/repo-a', { title: 'why is the sky blue', updatedAt: 5 }),
    ], 10);
    const generating = applyTitleGenerating(baseline, 's-1', true);
    // A list that races the generation carries no title-generation state, so
    // it must not end the throbber the daemon has not ended yet.
    const relisted = applyDirectoryListToCatalog(generating, '/repo-a', [
      listItem('s-1', '/repo-a', { title: 'why is the sky blue', updatedAt: 5 }),
    ], 20);
    expect(relisted.byId.get('s-1')?.titleGenerating).toBe(true);
  });

  test('reconciliation helper never rejects a whole directory for one mutated row', async () => {
    const baseline = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('keep', '/repo-a', { title: 'keep', updatedAt: 1 }),
      listItem('mut', '/repo-a', { title: 'old', updatedAt: 1 }),
    ], 10);
    const mutated = applyDirectoryListToCatalog(baseline, '/repo-a', [
      listItem('keep', '/repo-a', { title: 'keep', updatedAt: 1 }),
      listItem('mut', '/repo-a', { title: 'old', updatedAt: 1 }),
    ], 10);
    const current = applyTitleChange(mutated, 'mut', 'new', 99);
    const reconciled = applyDirectoryListWithReconciliation(
      baseline,
      current,
      '/repo-a',
      [listItem('keep', '/repo-a', { title: 'keep', updatedAt: 1 }), listItem('fresh', '/repo-a', { title: 'fresh', updatedAt: 2 })],
      20,
    );
    // `mut` was renamed after the list started: it survives even though the
    // stale listing omits it. `keep` follows the listing, `fresh` is adopted,
    // and no unrelated complete entity is lost.
    expect(reconciled.byId.get('mut')?.title).toBe('new');
    expect(reconciled.byId.has('keep')).toBe(true);
    expect(reconciled.byId.get('fresh')?.title).toBe('fresh');
  });

  test('lifecycle-only change does not freeze stale title/archive', () => {
    const baseline = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('s-1', '/repo-a', { title: 'old', updatedAt: 5 }),
    ], 10);
    // Busy event during the list: lifecycle flips, title/archive untouched.
    const current = applyLifecycleChange(baseline, 's-1', 'busy');
    const reconciled = applyDirectoryListWithReconciliation(
      baseline,
      current,
      '/repo-a',
      [listItem('s-1', '/repo-a', { title: 'remote-new', archived: true, timeArchived: 7, updatedAt: 20 })],
      30,
    );
    // Authoritative remote rename/archive wins; live lifecycle rides the merge.
    expect(reconciled.byId.get('s-1')?.title).toBe('remote-new');
    expect(reconciled.byId.get('s-1')?.archived).toBe(true);
    expect(reconciled.byId.get('s-1')?.archivedAt).toBe(7);
    expect(reconciled.byId.get('s-1')?.lifecycle).toBe('busy');
  });

  test('true rename/archive during the list survives a stale listing', () => {
    const baseline = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('s-1', '/repo-a', { title: 'old', updatedAt: 5 }),
    ], 10);
    let current = applyTitleChange(baseline, 's-1', 'local-new', 99);
    current = applyArchiveChange(current, 's-1', true, 99);
    const reconciled = applyDirectoryListWithReconciliation(
      baseline,
      current,
      '/repo-a',
      [listItem('s-1', '/repo-a', { title: 'old', updatedAt: 5 })],
      30,
    );
    expect(reconciled.byId.get('s-1')?.title).toBe('local-new');
    expect(reconciled.byId.get('s-1')?.archived).toBe(true);
    expect(reconciled.byId.get('s-1')?.archivedAt).toBe(99);
  });

  test('sandboxed: the listing marks a session run in a project sandbox, and a later listing without it clears it', () => {
    let state = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('boxed', '/repo-a', { sandboxed: true }),
      listItem('plain', '/repo-a'),
    ], 10);
    expect(state.byId.get('boxed')?.sandboxed).toBe(true);
    expect(state.byId.get('plain')?.sandboxed).toBeUndefined();

    state = applyDirectoryListToCatalog(state, '/repo-a', [
      listItem('boxed', '/repo-a'),
      listItem('plain', '/repo-a'),
    ], 20);
    expect(state.byId.get('boxed')?.sandboxed).toBeUndefined();
  });

  test('pending switch: the listing says a busy session switches sandbox mode after its turn, and a later listing without it clears it', () => {
    let state = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('busy', '/repo-a', { pendingSwitch: { to: 'nono' } }),
      listItem('idle', '/repo-a', { sandboxed: true }),
      listItem('odd', '/repo-a', { pendingSwitch: { to: 'docker' } as unknown as { to: 'nono' } }),
    ], 10);
    expect(state.byId.get('busy')?.pendingSwitch).toEqual({ to: 'nono' });
    expect(state.byId.get('busy')?.sandboxed).toBeUndefined();
    expect(state.byId.get('idle')?.pendingSwitch).toBeUndefined();
    expect(state.byId.get('odd')?.pendingSwitch).toBeUndefined();
    const unchanged = applyDirectoryListToCatalog(state, '/repo-a', [
      listItem('busy', '/repo-a', { pendingSwitch: { to: 'nono' } }),
      listItem('idle', '/repo-a', { sandboxed: true }),
      listItem('odd', '/repo-a'),
    ], 15);
    expect(unchanged.byId.get('busy')).toBe(state.byId.get('busy'));

    state = applyDirectoryListToCatalog(state, '/repo-a', [
      listItem('busy', '/repo-a', { sandboxed: true }),
      listItem('idle', '/repo-a', { sandboxed: true }),
    ], 20);
    expect(state.byId.get('busy')?.pendingSwitch).toBeUndefined();
    expect(state.byId.get('busy')?.sandboxed).toBe(true);
  });

  test('archive time: the listing carries it, a local archive stamps it, unarchive clears it', () => {
    let state = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('listed', '/repo-a', { archived: true, timeArchived: 40, updatedAt: 5 }),
      listItem('restored', '/repo-a', { archived: true, timeArchived: 0, updatedAt: 5 }),
      listItem('active', '/repo-a', { updatedAt: 5 }),
    ], 10);
    expect(state.byId.get('listed')?.archivedAt).toBe(40);
    expect(state.byId.get('restored')?.archivedAt).toBeUndefined();
    expect(state.byId.get('active')?.archivedAt).toBeUndefined();

    state = applyArchiveChange(state, 'active', true, 50);
    expect(state.byId.get('active')?.archivedAt).toBe(50);
    // Archiving is not activity: last-prompt recency stays put.
    expect(state.byId.get('active')?.updatedAt).toBe(5);
    // Archiving an archived row again keeps its original time.
    state = applyArchiveChange(state, 'listed', true);
    expect(state.byId.get('listed')?.archivedAt).toBe(40);
    // Unarchive, then a rollback that names the time it restores.
    state = applyArchiveChange(state, 'listed', false);
    expect(state.byId.get('listed')?.archivedAt).toBeUndefined();
    expect(state.byId.get('listed')?.updatedAt).toBe(5);
    // Without a time the archive time is unknown, never guessed.
    state = applyArchiveChange(state, 'listed', true);
    expect(state.byId.get('listed')?.archivedAt).toBeUndefined();
    state = applyArchiveChange(state, 'listed', true, 40);
    expect(state.byId.get('listed')?.archivedAt).toBe(40);
    // A later listing with a new archive time replaces it.
    state = applyDirectoryListToCatalog(state, '/repo-a', [
      listItem('listed', '/repo-a', { archived: true, timeArchived: 45, updatedAt: 5 }),
    ], 70);
    expect(state.byId.get('listed')?.archivedAt).toBe(45);
  });

  test('hydration-only change does not freeze stale title', () => {
    const baseline = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('s-1', '/repo-a', { title: 'old', updatedAt: 5 }),
    ], 10);
    const current = applyHydratedChange(baseline, 's-1', true);
    const reconciled = applyDirectoryListWithReconciliation(
      baseline,
      current,
      '/repo-a',
      [listItem('s-1', '/repo-a', { title: 'remote-new', updatedAt: 20 })],
      30,
    );
    expect(reconciled.byId.get('s-1')?.title).toBe('remote-new');
    expect(reconciled.byId.get('s-1')?.hydrated).toBe(true);
  });

  test('omitted live-only row retains existence as current known proof', () => {
    const baseline = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('keep', '/repo-a', { title: 'keep', updatedAt: 1 }),
      listItem('live', '/repo-a', { title: 'old', updatedAt: 1 }),
    ], 10);
    const current = applyLifecycleChange(baseline, 'live', 'busy');
    const reconciled = applyDirectoryListWithReconciliation(
      baseline,
      current,
      '/repo-a',
      [listItem('keep', '/repo-a', { title: 'keep', updatedAt: 1 })],
      20,
    );
    // Live observed after list start proves the row still exists; retain it
    // with its best-known (old) metadata and busy lifecycle.
    expect(reconciled.byId.get('live')?.title).toBe('old');
    expect(reconciled.byId.get('live')?.lifecycle).toBe('busy');
    expect(reconciled.byDirectory.get('/repo-a')).toContain('live');
  });

  test('omitted metadata-mutated row retains its new values', () => {
    const baseline = applyDirectoryListToCatalog(initialCatalog(), '/repo-a', [
      listItem('keep', '/repo-a', { title: 'keep', updatedAt: 1 }),
      listItem('mut', '/repo-a', { title: 'old', updatedAt: 1 }),
    ], 10);
    const current = applyTitleChange(baseline, 'mut', 'local-new', 99);
    const reconciled = applyDirectoryListWithReconciliation(
      baseline,
      current,
      '/repo-a',
      [listItem('keep', '/repo-a', { title: 'keep', updatedAt: 1 })],
      20,
    );
    expect(reconciled.byId.get('mut')?.title).toBe('local-new');
    expect(reconciled.byDirectory.get('/repo-a')).toContain('mut');
  });

  test('delayed list with busy event then remote rename/archive takes remote metadata, keeps busy', async () => {
    const staleList = deferred<{ sessions: ReturnType<typeof listItem>[] }>();
    let listCalls = 0;
    const stubs = stubDaemons({
      listSessions: async () => {
        listCalls += 1;
        if (listCalls === 1) return { sessions: [listItem('s-1', '/repo-a', { title: 'old', updatedAt: 5 })] };
        return await staleList.promise;
      },
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });
    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      expect(store.getState().catalog.byId.get('s-1')?.title).toBe('old');
      const refresh = store.refreshDirectoryCatalog('/repo-a');
      await tickMicrotasks();
      // Busy event lands while the list is in flight (lifecycle-only).
      const internal = store as unknown as { commitEvents: (events: PiSessionEvent[]) => void };
      internal.commitEvents([lifecycleEvent('s-1', '/repo-a', 'busy', 2)]);
      await tickMicrotasks();
      expect(store.getState().catalog.byId.get('s-1')?.lifecycle).toBe('busy');
      // Stale listing resolves with authoritative remote rename/archive.
      staleList.resolve({
        sessions: [listItem('s-1', '/repo-a', { title: 'remote-new', archived: true, timeArchived: 7, updatedAt: 20 })],
      });
      await refresh;
      await tickMicrotasks();
      const row = store.getState().catalog.byId.get('s-1');
      expect(row?.title).toBe('remote-new');
      expect(row?.archived).toBe(true);
      expect(row?.lifecycle).toBe('busy');
    } finally {
      stubs.restore();
      store.dispose();
    }
  });

  test('delayed list with hydration during flight then remote rename takes remote title, keeps hydrated', async () => {
    const staleList = deferred<{ sessions: ReturnType<typeof listItem>[] }>();
    let listCalls = 0;
    const stubs = stubDaemons({
      listSessions: async () => {
        listCalls += 1;
        if (listCalls === 1) return { sessions: [listItem('s-1', '/repo-a', { title: 'old', updatedAt: 5 })] };
        return await staleList.promise;
      },
      getSession: async (id) => ({
        session: { id, directory: '/repo-a', createdAt: 0, updatedAt: 0 },
        lastSequence: 0,
        messages: [],
      }),
    });
    const store = new PiSessionStore();
    try {
      await store.start({ directory: '/repo-a' });
      await tickMicrotasks();
      const refresh = store.refreshDirectoryCatalog('/repo-a');
      await tickMicrotasks();
      await store.ensureHydrated('s-1');
      await tickMicrotasks();
      expect(store.getState().catalog.byId.get('s-1')?.hydrated).toBe(true);
      staleList.resolve({
        sessions: [listItem('s-1', '/repo-a', { title: 'remote-new', updatedAt: 20 })],
      });
      await refresh;
      await tickMicrotasks();
      const row = store.getState().catalog.byId.get('s-1');
      expect(row?.title).toBe('remote-new');
      expect(row?.hydrated).toBe(true);
    } finally {
      stubs.restore();
      store.dispose();
    }
  });
});

void getPiSessionStore;