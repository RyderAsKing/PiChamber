import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { PiSessionStore } from '@/apps/pi-session-store';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { applyDirectoryListToCatalog, initialCatalog } from '@/sync/pi-session-catalog';
import { createPiSessionCatalogCache, type PiSessionCatalogCache } from '@/sync/pi-session-catalog-cache';

import { FakePi } from './__tests__/fake-pi';

const STORAGE_KEY = 'pichamber.piSessionCatalog.v1';

const memoryStorage = (): Storage => {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  } as Storage;
};

let pi: FakePi;
let storage: Storage;
let cache: PiSessionCatalogCache;
beforeEach(() => {
  pi = new FakePi();
  storage = memoryStorage();
  cache = createPiSessionCatalogCache(storage, { flushDelayMs: 0 });
});
afterEach(() => {
  cache.dispose();
  pi.dispose();
});

/** A catalog that listed these sessions of `/repo`. */
const listed = (...ids: string[]) => applyDirectoryListToCatalog(
  initialCatalog(),
  '/repo',
  ids.map((id) => ({
    session: { id, directory: '/repo', title: `Session ${id}`, createdAt: 1, updatedAt: 2, messageCount: 2 },
    preview: `Preview ${id}`,
    updatedAt: 2,
  })),
  10,
);
const save = (runtimeKey: string, catalog = listed('s1')) => {
  cache.schedule(runtimeKey, catalog);
  cache.flush();
};
const savedIds = (runtimeKey: string) => {
  const saved = cache.read(runtimeKey);
  return saved && [...saved.byId.keys()];
};

describe('starting from the saved session list', () => {
  let store: PiSessionStore;
  beforeEach(() => {
    save(getRuntimeKey(), listed('s1', 's2'));
    store = new PiSessionStore(cache);
  });
  afterEach(() => store.dispose());

  test('shows the saved rows before asking the server, as not yet confirmed', () => {
    expect([...store.getState().catalog.byId.keys()]).toEqual(['s1', 's2']);
    expect(store.getState().catalog.listStatusByDirectory.get('/repo')).toBe('idle');
    expect(pi.requests).toEqual([]);
  });

  test('a folder that turns out to be empty is saved as empty', async () => {
    await store.refreshDirectoryCatalog('/repo');
    expect(store.getState().catalog.byId.size).toBe(0);
    store.dispose();
    expect(cache.read(getRuntimeKey())?.byDirectory.get('/repo')).toEqual([]);
  });

  test('a listing that fails loses neither the rows nor what is saved', async () => {
    pi.fail('listSessions', new Error('offline'));
    await store.refreshDirectoryCatalog('/repo');
    expect(store.getState().catalog.byId.size).toBe(2);
    expect(store.getState().catalog.listStatusByDirectory.get('/repo')).toBe('failed');
    store.dispose();
    expect(savedIds(getRuntimeKey())).toEqual(['s1', 's2']);
  });
});

test('a saved row keeps its details but not what the session was doing or asking', () => {
  const catalog = listed('s1');
  const row = catalog.byId.get('s1')!;
  save('server', {
    ...catalog,
    byId: new Map([['s1', {
      ...row, lifecycle: 'busy' as const, hydrated: true, pendingInput: { count: 1, kind: 'input' as const, since: 5 },
    }]]),
  });
  expect(cache.read('server')?.byId.get('s1')).toEqual({
    id: 's1', directory: '/repo', parentId: null, title: 'Session s1', archived: false, createdAt: 1, updatedAt: 2,
    preview: 'Preview s1', messageCount: 2, lifecycle: 'idle', hydrated: false,
  });
});

test('each server has its own list, and only the four saved last are kept', () => {
  cache.schedule('server-0', listed('s0'));
  cache.schedule('server-1', listed('s1'));
  cache.flush();
  expect(savedIds('server-0')).toEqual(['s0']);
  expect(savedIds('server-1')).toEqual(['s1']);
  for (const number of [2, 3, 4]) save(`server-${number}`, listed(`s${number}`));
  expect(savedIds('server-0')).toBeNull();
  expect(savedIds('server-1')).toEqual(['s1']);
  expect(savedIds('server-4')).toEqual(['s4']);
});

test('one damaged entry makes the whole list unusable instead of partly right', () => {
  const read = (change: (saved: { directories: Array<{ directory: string; sessions: Array<Record<string, unknown>> }> }) => void) => {
    save('server', listed('s1', 's2'));
    const envelope = JSON.parse(storage.getItem(STORAGE_KEY)!);
    change(envelope.runtimes.server);
    storage.setItem(STORAGE_KEY, JSON.stringify(envelope));
    return savedIds('server');
  };
  expect(read(() => undefined)).toEqual(['s1', 's2']);
  for (const damage of [
    { id: '' }, { id: 's2' }, { id: 'x'.repeat(600) }, { parentId: 5 }, { title: null }, { archived: 'no' },
    { createdAt: -1 }, { updatedAt: 'today' }, { preview: 5 }, { messageCount: 1.5 },
  ]) {
    expect(read((saved) => Object.assign(saved.directories[0].sessions[0], damage))).toBeNull();
  }
  expect(read((saved) => { saved.directories.push(saved.directories[0]); })).toBeNull();
  storage.setItem(STORAGE_KEY, 'not json');
  expect(savedIds('server')).toBeNull();
});

test('storage that refuses to work is only a missing cache', () => {
  storage.getItem = () => { throw new Error('blocked'); };
  storage.setItem = () => { throw new Error('full'); };
  save('server');
  expect(savedIds('server')).toBeNull();
});
