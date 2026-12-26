import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { Extension } from '@codemirror/state';
import type { LspServerInfo, LspServersResponse } from './types';

type PluginOptions = { priority?: number };

type AcquireRecord = {
  serverId: string;
  fileUri: string;
  languageId?: string;
  options?: PluginOptions;
  extension: Extension;
};

type ConnectionRecord = {
  directory: string;
  serverId: string;
  initializationOptions?: Record<string, unknown>;
  releaseCount: number;
  /** Successful `acquire` calls for this connection. */
  acquireCount: number;
  /** Acquired successes minus releases: the connection's live refcount. */
  refCount: number;
};

const catalogs = new Map<string, LspServersResponse | Error>();
const fetchCalls: string[] = [];
const trustCalls: string[] = [];
const toastCalls: Array<{ kind: 'warning' | 'error'; message: string; options?: unknown }> = [];
const connections = new Map<string, ConnectionRecord>();
const acquires: AcquireRecord[] = [];
const acquireAttempts: string[] = [];
// Model a synchronous acquisition failure for one server id with the exact error.
const failingAcquireServerIds = new Map<string, Error>();
const releasedServerIds: string[] = [];
let extensionSeq = 0;

mock.module('./api', () => ({
  fetchLspServers: async (directory: string) => {
    fetchCalls.push(directory);
    const catalog = catalogs.get(directory);
    if (catalog instanceof Error) throw catalog;
    if (!catalog) throw new Error(`Missing test catalog for ${directory}`);
    return catalog;
  },
  saveLspConfig: async () => ({ servers: [], trustedDirectories: [] }),
  trustLspDirectory: async (directory: string) => {
    trustCalls.push(directory);
    return [directory];
  },
}));

mock.module('./connection', () => ({
  resetLspConnections: () => {},
  getLspConnection: (
    directory: string,
    serverId: string,
    initializationOptions?: Record<string, unknown>,
  ) => {
    const key = `${directory}\0${serverId}`;
    let record = connections.get(key);
    if (!record) {
      record = {
        directory,
        serverId,
        initializationOptions,
        releaseCount: 0,
        acquireCount: 0,
        refCount: 0,
      };
      connections.set(key, record);
    }
    const connectionRecord = record;

    return {
      acquire: (fileUri: string, languageId?: string, options?: PluginOptions) => {
        acquireAttempts.push(serverId);
        const failure = failingAcquireServerIds.get(serverId);
        if (failure) throw failure;
        extensionSeq += 1;
        const extension = { plugin: serverId, seq: extensionSeq } as unknown as Extension;
        connectionRecord.acquireCount += 1;
        connectionRecord.refCount = connectionRecord.acquireCount - connectionRecord.releaseCount;
        acquires.push({ serverId, fileUri, languageId, options, extension });
        return extension;
      },
      release: () => {
        connectionRecord.releaseCount += 1;
        connectionRecord.refCount = connectionRecord.acquireCount - connectionRecord.releaseCount;
        releasedServerIds.push(serverId);
      },
    };
  },
}));

mock.module('@/components/ui/toast', () => ({
  toast: {
    warning: (message: string, options?: unknown) => {
      toastCalls.push({ kind: 'warning', message, options });
    },
    error: (message: string, options?: unknown) => {
      toastCalls.push({ kind: 'error', message, options });
    },
  },
}));

const { resolveLspEditorExtension } = await import('./resolveLspEditorExtension');
const { clearLspServerCatalogCache } = await import('./serverCatalog');

const createServer = (overrides: Partial<LspServerInfo> = {}): LspServerInfo => ({
  id: 'typescript',
  name: 'TypeScript',
  command: 'typescript-language-server',
  args: ['--stdio'],
  extensions: { ts: 'typescript', tsx: 'typescriptreact', js: 'javascript' },
  enabled: true,
  installed: true,
  ...overrides,
});

const useCatalog = (
  directory: string,
  servers: LspServerInfo[],
  trusted = true,
): LspServersResponse => {
  const catalog: LspServersResponse = { directory, trusted, servers };
  catalogs.set(directory, catalog);
  return catalog;
};

const signal = () => new AbortController().signal;

const connectionFor = (directory: string, serverId: string): ConnectionRecord => {
  const record = connections.get(`${directory}\0${serverId}`);
  if (!record) throw new Error(`No connection acquired for ${serverId}`);
  return record;
};

const recordFor = (directory: string, serverId: string): ConnectionRecord | undefined =>
  connections.get(`${directory}\0${serverId}`);

const acquireCountFor = (directory: string, serverId: string): number =>
  recordFor(directory, serverId)?.acquireCount ?? 0;

const releaseCountFor = (directory: string, serverId: string): number =>
  recordFor(directory, serverId)?.releaseCount ?? 0;

const refCountFor = (directory: string, serverId: string): number =>
  recordFor(directory, serverId)?.refCount ?? 0;

beforeEach(() => {
  catalogs.clear();
  fetchCalls.length = 0;
  trustCalls.length = 0;
  toastCalls.length = 0;
  connections.clear();
  acquires.length = 0;
  acquireAttempts.length = 0;
  failingAcquireServerIds.clear();
  releasedServerIds.length = 0;
  extensionSeq = 0;
  clearLspServerCatalogCache();
});

describe('resolveLspEditorExtension', () => {
  test('acquires every matching installed server in catalog order and returns their extensions as an array', async () => {
    const directory = '/repo-multi';
    const zeta = createServer({ id: 'zeta', extensions: { ts: 'typescript' } });
    const unrelated = createServer({ id: 'python', extensions: { py: 'python' } });
    const alpha = createServer({ id: 'alpha', extensions: { ts: 'typescriptreact' } });
    const mid = createServer({ id: 'mid', extensions: { ts: 'javascript' } });
    useCatalog(directory, [zeta, unrelated, alpha, mid]);

    const handle = await resolveLspEditorExtension(
      { directory, filePath: `${directory}/src/app.ts` },
      signal(),
    );

    expect(handle).not.toBeNull();
    expect(acquires.map((call) => call.serverId)).toEqual(['zeta', 'alpha', 'mid']);
    expect(acquires.map((call) => call.languageId)).toEqual([
      'typescript',
      'typescriptreact',
      'javascript',
    ]);
    expect(acquires.map((call) => call.fileUri)).toEqual([
      'file:///repo-multi/src/app.ts',
      'file:///repo-multi/src/app.ts',
      'file:///repo-multi/src/app.ts',
    ]);
    expect(Array.isArray(handle!.extension)).toBe(true);
    expect(handle!.extension).toEqual(acquires.map((call) => call.extension));
  });

  test('gives each matched plugin a descending positive integer priority in catalog order', async () => {
    const directory = '/repo-priorities';
    useCatalog(directory, [
      createServer({ id: 'first', extensions: { ts: 'typescript' } }),
      createServer({ id: 'second', extensions: { ts: 'typescript' } }),
      createServer({ id: 'third', extensions: { ts: 'typescript' } }),
    ]);

    const handle = await resolveLspEditorExtension(
      { directory, filePath: `${directory}/src/app.ts` },
      signal(),
    );

    expect(handle).not.toBeNull();
    expect(acquires).toHaveLength(3);
    const priorities = acquires.map((call) => call.options?.priority);
    for (const priority of priorities) {
      expect(typeof priority).toBe('number');
      expect(Number.isInteger(priority)).toBe(true);
      expect(priority as number).toBeGreaterThan(0);
    }
    expect(priorities[0] as number).toBeGreaterThan(priorities[1] as number);
    expect(priorities[1] as number).toBeGreaterThan(priorities[2] as number);
  });

  test('considers only installed servers', async () => {
    const directory = '/repo-installed';
    useCatalog(directory, [
      createServer({ id: 'uninstalled-first', installed: false, extensions: { ts: 'typescript' } }),
      createServer({ id: 'installed', installed: true, extensions: { ts: 'typescriptreact' } }),
      createServer({ id: 'uninstalled-last', installed: false, extensions: { ts: 'javascript' } }),
    ]);

    const handle = await resolveLspEditorExtension(
      { directory, filePath: `${directory}/src/app.ts` },
      signal(),
    );

    expect(handle).not.toBeNull();
    expect(acquires.map((call) => call.serverId)).toEqual(['installed']);
  });

  test('returns null when matches exist but none are installed', async () => {
    const directory = '/repo-all-uninstalled';
    useCatalog(directory, [
      createServer({ id: 'uninstalled', installed: false }),
    ]);

    const handle = await resolveLspEditorExtension(
      { directory, filePath: `${directory}/src/app.ts` },
      signal(),
    );

    expect(handle).toBeNull();
    expect(acquires).toHaveLength(0);
  });

  test('ignores disabled servers and servers whose extensions do not map the file', async () => {
    const directory = '/repo-disabled';
    useCatalog(directory, [
      createServer({ id: 'disabled-match', enabled: false, extensions: { ts: 'typescript' } }),
      createServer({ id: 'python', extensions: { py: 'python' } }),
      createServer({ id: 'enabled-match', extensions: { ts: 'typescript' } }),
    ]);

    const handle = await resolveLspEditorExtension(
      { directory, filePath: `${directory}/src/app.ts` },
      signal(),
    );

    expect(handle).not.toBeNull();
    expect(acquires.map((call) => call.serverId)).toEqual(['enabled-match']);
  });

  test('returns null and acquires nothing for an unknown extension', async () => {
    const directory = '/repo-unknown-extension';
    useCatalog(directory, [createServer()]);

    const handle = await resolveLspEditorExtension(
      { directory, filePath: `${directory}/notes.xyz` },
      signal(),
    );

    expect(handle).toBeNull();
    expect(acquires).toHaveLength(0);
  });

  test('returns null when no server maps the file extension', async () => {
    const directory = '/repo-no-match';
    useCatalog(directory, [createServer()]);

    const handle = await resolveLspEditorExtension(
      { directory, filePath: `${directory}/main.py` },
      signal(),
    );

    expect(handle).toBeNull();
    expect(acquires).toHaveLength(0);
  });

  test('an untrusted directory shows one trust toast and acquires nothing', async () => {
    const directory = '/repo-untrusted';
    useCatalog(directory, [createServer()], false);

    const first = await resolveLspEditorExtension(
      { directory, filePath: `${directory}/src/app.ts` },
      signal(),
    );
    const second = await resolveLspEditorExtension(
      { directory, filePath: `${directory}/src/app.ts` },
      signal(),
    );

    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(acquires).toHaveLength(0);
    expect(releasedServerIds).toHaveLength(0);
    expect(toastCalls.filter((call) => call.kind === 'warning')).toHaveLength(1);
  });

  test('an untrusted directory with an installed match behind an uninstalled match still shows the trust toast', async () => {
    const directory = '/repo-untrusted-installed';
    useCatalog(
      directory,
      [
        createServer({ id: 'uninstalled', installed: false }),
        createServer({ id: 'installed', installed: true }),
      ],
      false,
    );

    const handle = await resolveLspEditorExtension(
      { directory, filePath: `${directory}/src/app.ts` },
      signal(),
    );

    expect(handle).toBeNull();
    expect(acquires).toHaveLength(0);
    expect(toastCalls.filter((call) => call.kind === 'warning')).toHaveLength(1);
  });

  test('release releases every acquired connection exactly once', async () => {
    const directory = '/repo-release';
    useCatalog(directory, [
      createServer({ id: 'one', extensions: { ts: 'typescript' } }),
      createServer({ id: 'two', extensions: { ts: 'typescriptreact' } }),
      createServer({ id: 'three', extensions: { ts: 'javascript' } }),
    ]);

    const handle = await resolveLspEditorExtension(
      { directory, filePath: `${directory}/src/app.ts` },
      signal(),
    );

    expect(handle).not.toBeNull();
    expect(acquires).toHaveLength(3);
    expect(releasedServerIds).toEqual([]);

    handle!.release();

    expect(releasedServerIds).toHaveLength(3);
    expect([...releasedServerIds].sort()).toEqual(['one', 'three', 'two']);
    expect(connectionFor(directory, 'one').releaseCount).toBe(1);
    expect(connectionFor(directory, 'two').releaseCount).toBe(1);
    expect(connectionFor(directory, 'three').releaseCount).toBe(1);
  });

  test('rolls back the first acquisition and leaves no handle when the second server acquire throws', async () => {
    const directory = '/repo-rollback-second';
    const failure = new Error('could not create the second plugin');
    useCatalog(directory, [
      createServer({ id: 'one', extensions: { ts: 'typescript' } }),
      createServer({ id: 'two', extensions: { ts: 'typescriptreact' } }),
      createServer({ id: 'three', extensions: { ts: 'javascript' } }),
    ]);
    failingAcquireServerIds.set('two', failure);

    const outcome = await resolveLspEditorExtension(
      { directory, filePath: `${directory}/src/app.ts` },
      signal(),
    ).then(
      (handle) => ({ kind: 'resolved' as const, handle }),
      (error: unknown) => ({ kind: 'rejected' as const, error }),
    );

    expect(outcome.kind).toBe('rejected');
    if (outcome.kind !== 'rejected') return;
    expect(outcome.error).toBe(failure);
    // The third server is never reached after the synchronous failure.
    expect(acquireAttempts).toEqual(['one', 'two']);
    expect(acquires.map((call) => call.serverId)).toEqual(['one']);
    expect(acquireCountFor(directory, 'three')).toBe(0);
    expect(releasedServerIds).toEqual(['one']);
    expect(releaseCountFor(directory, 'one')).toBe(1);
    expect(releaseCountFor(directory, 'two')).toBe(0);
    expect(releaseCountFor(directory, 'three')).toBe(0);
    expect(refCountFor(directory, 'one')).toBe(0);
    expect(refCountFor(directory, 'two')).toBe(0);
    expect(refCountFor(directory, 'three')).toBe(0);
  });

  test('rolls back both earlier acquisitions and leaves no handle when the third server acquire throws', async () => {
    const directory = '/repo-rollback-third';
    const failure = new Error('could not create the third plugin');
    useCatalog(directory, [
      createServer({ id: 'one', extensions: { ts: 'typescript' } }),
      createServer({ id: 'two', extensions: { ts: 'typescriptreact' } }),
      createServer({ id: 'three', extensions: { ts: 'javascript' } }),
    ]);
    failingAcquireServerIds.set('three', failure);

    const outcome = await resolveLspEditorExtension(
      { directory, filePath: `${directory}/src/app.ts` },
      signal(),
    ).then(
      (handle) => ({ kind: 'resolved' as const, handle }),
      (error: unknown) => ({ kind: 'rejected' as const, error }),
    );

    expect(outcome.kind).toBe('rejected');
    if (outcome.kind !== 'rejected') return;
    expect(outcome.error).toBe(failure);
    expect(acquireAttempts).toEqual(['one', 'two', 'three']);
    expect(acquires.map((call) => call.serverId)).toEqual(['one', 'two']);
    expect([...releasedServerIds].sort()).toEqual(['one', 'two']);
    expect(releasedServerIds).toHaveLength(2);
    expect(releaseCountFor(directory, 'one')).toBe(1);
    expect(releaseCountFor(directory, 'two')).toBe(1);
    expect(releaseCountFor(directory, 'three')).toBe(0);
    expect(refCountFor(directory, 'one')).toBe(0);
    expect(refCountFor(directory, 'two')).toBe(0);
    expect(refCountFor(directory, 'three')).toBe(0);
  });

  test('keeps single-server behavior: acquires the one match and releases it once', async () => {
    const directory = '/repo-single';
    const initializationOptions = { typescript: { tsserver: { path: '/tools/tsserver.js' } } };
    useCatalog(directory, [createServer({ id: 'typescript', initializationOptions })]);

    const handle = await resolveLspEditorExtension(
      { directory, filePath: `${directory}/src/app.ts` },
      signal(),
    );

    expect(handle).not.toBeNull();
    expect(acquires).toHaveLength(1);
    expect(acquires[0]?.serverId).toBe('typescript');
    expect(acquires[0]?.languageId).toBe('typescript');
    expect(acquires[0]?.fileUri).toBe('file:///repo-single/src/app.ts');
    expect(connectionFor(directory, 'typescript').initializationOptions).toEqual(
      initializationOptions,
    );
    expect(Array.isArray(handle!.extension)).toBe(true);
    expect(handle!.extension).toEqual([acquires[0]?.extension]);

    handle!.release();
    expect(connectionFor(directory, 'typescript').releaseCount).toBe(1);
  });
});
