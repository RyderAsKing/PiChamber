import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { LspConfig, LspServersResponse } from './types';

type FetchRecord = { directory: string; signal?: AbortSignal };

const catalogResponses = new Map<string, LspServersResponse[]>();
const fetchCalls: FetchRecord[] = [];
let resetCalls = 0;
let onReset: (() => void) | null = null;
const cleanups: Array<() => void> = [];

mock.module('./api', () => ({
  fetchLspServers: async (directory: string, signal?: AbortSignal) => {
    fetchCalls.push({ directory, signal });
    const queue = catalogResponses.get(directory);
    const next = queue?.shift();
    if (!next) throw new Error(`Unexpected catalog fetch for ${directory}`);
    return next;
  },
  // Sentinel only: the save entry point takes the write request thunk itself, so
  // this module never decides what is written. It exists so the current
  // old-shaped production module still resolves its import while red.
  saveLspConfig: async () => ({ servers: [], trustedDirectories: [] }),
}));

mock.module('./connection', () => ({
  resetLspConnections: () => {
    resetCalls += 1;
    onReset?.();
  },
}));

const {
  clearLspServerCatalogCache,
  getServerCatalog,
  saveLspSettings,
  subscribeLspServerCatalog,
} = await import('./serverCatalog');

const catalogResponse = (directory: string, serverId: string): LspServersResponse => ({
  directory,
  trusted: true,
  servers: [
    {
      id: serverId,
      name: serverId,
      command: 'language-server',
      args: ['--stdio'],
      extensions: { ts: 'typescript' },
      enabled: true,
      installed: true,
    },
  ],
});

const storedConfig = (trustedDirectories: string[]): LspConfig => ({
  servers: [
    {
      id: 'typescript',
      name: 'TypeScript',
      command: 'typescript-language-server',
      args: ['--stdio'],
      extensions: { ts: 'typescript' },
      enabled: false,
      envKeys: [],
    },
  ],
  trustedDirectories,
});

const queueCatalogs = (directory: string, ...responses: LspServersResponse[]): void => {
  catalogResponses.set(directory, [...responses]);
};

const fetchCount = (directory: string): number =>
  fetchCalls.filter((call) => call.directory === directory).length;

beforeEach(() => {
  catalogResponses.clear();
  fetchCalls.length = 0;
  resetCalls = 0;
  onReset = null;
  clearLspServerCatalogCache();
});

afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups.length = 0;
  onReset = null;
  clearLspServerCatalogCache();
});

describe('saveLspSettings', () => {
  test('successful save calls the request thunk once, returns its config, clears the cache, resets connections once and notifies each subscriber once', async () => {
    const directory = '/repo-save';
    const initialCatalog = catalogResponse(directory, 'initial');
    const refreshedCatalog = catalogResponse(directory, 'refreshed');
    queueCatalogs(directory, initialCatalog, refreshedCatalog);

    expect(await getServerCatalog(directory)).toBe(initialCatalog);
    expect(await getServerCatalog(directory)).toBe(initialCatalog);
    expect(fetchCount(directory)).toBe(1);

    const stored = storedConfig(['/repo-save']);
    let requestCalls = 0;
    const request = async (): Promise<LspConfig> => {
      requestCalls += 1;
      return stored;
    };

    const firstNotifications: number[] = [];
    cleanups.push(subscribeLspServerCatalog(() => firstNotifications.push(1)));
    const secondNotifications: number[] = [];
    cleanups.push(subscribeLspServerCatalog(() => secondNotifications.push(1)));

    const result = await saveLspSettings(request);

    expect(result).toBe(stored);
    expect(requestCalls).toBe(1);
    expect(resetCalls).toBe(1);
    expect(firstNotifications).toHaveLength(1);
    expect(secondNotifications).toHaveLength(1);

    const refetched = await getServerCatalog(directory);
    expect(refetched).toBe(refreshedCatalog);
    expect(refetched).not.toBe(initialCatalog);
    expect(fetchCount(directory)).toBe(2);
  });

  test('successful save orders the request, cache clear, connection reset and subscriber notification', async () => {
    const requestProbe = '/repo-order-request';
    const resetProbe = '/repo-order-reset';
    const notifyProbe = '/repo-order-notify';
    const requestInitial = catalogResponse(requestProbe, 'request-initial');
    const resetInitial = catalogResponse(resetProbe, 'reset-initial');
    const notifyInitial = catalogResponse(notifyProbe, 'notify-initial');
    queueCatalogs(requestProbe, requestInitial, catalogResponse(requestProbe, 'request-refreshed'));
    queueCatalogs(resetProbe, resetInitial, catalogResponse(resetProbe, 'reset-refreshed'));
    queueCatalogs(notifyProbe, notifyInitial, catalogResponse(notifyProbe, 'notify-refreshed'));
    expect(await getServerCatalog(requestProbe)).toBe(requestInitial);
    expect(await getServerCatalog(resetProbe)).toBe(resetInitial);
    expect(await getServerCatalog(notifyProbe)).toBe(notifyInitial);

    const events: string[] = [];

    // The cache must still be intact while the save request is running.
    const saved = storedConfig([requestProbe]);
    let cacheIntactDuringRequest = false;
    let requestSawCachedCatalog = false;
    const request = async (): Promise<LspConfig> => {
      events.push('request');
      const before = fetchCount(requestProbe);
      const during = await getServerCatalog(requestProbe);
      cacheIntactDuringRequest = fetchCount(requestProbe) === before;
      requestSawCachedCatalog = during === requestInitial;
      return saved;
    };

    // The reset must observe an already cleared cache, so its refetch is new.
    let resetRefetched = false;
    onReset = () => {
      events.push('reset');
      const before = fetchCount(resetProbe);
      void getServerCatalog(resetProbe);
      resetRefetched = fetchCount(resetProbe) > before;
    };

    // The listener must observe the reset already done and the cache cleared.
    let notifySawResetCalls: number | null = null;
    let notifyRefetched = false;
    cleanups.push(subscribeLspServerCatalog(() => {
      events.push('notify');
      notifySawResetCalls = resetCalls;
      const before = fetchCount(notifyProbe);
      void getServerCatalog(notifyProbe);
      notifyRefetched = fetchCount(notifyProbe) > before;
    }));

    const result = await saveLspSettings(request);

    expect(result).toBe(saved);
    expect(events).toEqual(['request', 'reset', 'notify']);
    expect(cacheIntactDuringRequest).toBe(true);
    expect(requestSawCachedCatalog).toBe(true);
    expect(resetCalls).toBe(1);
    expect(resetRefetched).toBe(true);
    expect(notifySawResetCalls).toBe(1);
    expect(notifyRefetched).toBe(true);
  });

  test('failed save propagates the request error without resetting connections, notifying subscribers or clearing the cache', async () => {
    const directory = '/repo-save-failure';
    const cachedCatalog = catalogResponse(directory, 'cached');
    queueCatalogs(directory, cachedCatalog);
    const cachedPromise = await getServerCatalog(directory);
    expect(cachedPromise).toBe(cachedCatalog);
    expect(fetchCount(directory)).toBe(1);

    const failure = new Error('Could not save the language server settings');
    let requestCalls = 0;
    const request = async (): Promise<LspConfig> => {
      requestCalls += 1;
      throw failure;
    };

    const notifications: number[] = [];
    cleanups.push(subscribeLspServerCatalog(() => notifications.push(1)));

    let caught: unknown;
    try {
      await saveLspSettings(request);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(failure);
    expect(requestCalls).toBe(1);
    expect(resetCalls).toBe(0);
    expect(notifications).toHaveLength(0);

    // The cached catalog promise is still served without a new fetch.
    expect(await getServerCatalog(directory)).toBe(cachedCatalog);
    expect(fetchCount(directory)).toBe(1);
  });
});
