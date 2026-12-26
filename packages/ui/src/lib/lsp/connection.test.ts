import { describe, expect, test } from 'bun:test';
import type { Extension } from '@codemirror/state';
import type { Transport } from '@acode.app/lsp-client';
import {
  LspConnection,
  type LspClientLike,
  type LspConnectionOptions,
  type LspTransportHandle,
} from './connection';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

const createDeferred = <T,>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

type ScheduledTask = { run: () => void; delayMs: number; cancelled: boolean };

/** Manual scheduler: tasks only run when the test calls runNext(). */
const createScheduler = () => {
  const tasks: ScheduledTask[] = [];
  const schedule = (run: () => void, delayMs: number) => {
    const task: ScheduledTask = { run, delayMs, cancelled: false };
    tasks.push(task);
    return () => {
      task.cancelled = true;
    };
  };
  const pending = () => tasks.filter((task) => !task.cancelled);
  const runNext = () => {
    const [task] = pending();
    if (!task) throw new Error('No scheduled task to run');
    task.cancelled = true;
    task.run();
  };
  return { schedule, tasks, pending, runNext };
};

type FakeHandle = LspTransportHandle & {
  closeCount: number;
  sent: string[];
  subscribed: Array<(message: string) => void>;
  unsubscribed: Array<(message: string) => void>;
};

const createHandle = (): FakeHandle => {
  const handle: FakeHandle = {
    transport: {
      send: (message) => {
        handle.sent.push(message);
      },
      subscribe: (handler) => {
        handle.subscribed.push(handler);
      },
      unsubscribe: (handler) => {
        handle.unsubscribed.push(handler);
      },
    },
    close: () => {
      handle.closeCount += 1;
    },
    closeCount: 0,
    sent: [],
    subscribed: [],
    unsubscribed: [],
  };
  return handle;
};

type ConnectCall = { transport: Transport; deferred: Deferred<unknown> };
type PluginCall = { fileUri: string; languageId?: string; options?: unknown; extension: Extension };

const createFakeClient = () => {
  const connectCalls: ConnectCall[] = [];
  const pluginCalls: PluginCall[] = [];
  let disconnectCount = 0;
  const client: LspClientLike = {
    connect: (transport) => {
      const deferred = createDeferred<unknown>();
      connectCalls.push({ transport, deferred });
      return deferred.promise;
    },
    disconnect: () => {
      disconnectCount += 1;
    },
    plugin: (fileUri, languageId, options) => {
      const extension = [{ fileUri, languageId, options }] as unknown as Extension;
      pluginCalls.push({ fileUri, languageId, options, extension });
      return extension;
    },
  };
  return { client, connectCalls, pluginCalls, disconnectCount: () => disconnectCount };
};

const createHarness = (overrides: Partial<LspConnectionOptions> = {}) => {
  const scheduler = createScheduler();
  const fakeClient = createFakeClient();
  const handles: FakeHandle[] = [];
  let openTransportCalls = 0;
  let createClientCalls = 0;
  const connection = new LspConnection({
    directory: '/repo',
    serverId: 'typescript',
    openTransport: async () => {
      openTransportCalls += 1;
      const handle = createHandle();
      handles.push(handle);
      return handle;
    },
    createClient: () => {
      createClientCalls += 1;
      return fakeClient.client;
    },
    schedule: scheduler.schedule,
    ...overrides,
  });
  return {
    connection,
    scheduler,
    ...fakeClient,
    handles,
    openTransportCalls: () => openTransportCalls,
    createClientCalls: () => createClientCalls,
  };
};

/** Let async connect/openTransport chains settle without real timers. */
const flush = async () => {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
};

/**
 * Fake client with the REAL LSPClient initialization semantics: there is one
 * `initializing` promise per client, reused by every `connect()`, and only
 * `disconnect()` replaces it with a fresh pending promise.
 */
const createRealisticFakeClient = () => {
  const events: Array<'connect' | 'disconnect'> = [];
  const connectCalls: Array<{ transport: Transport; promise: Promise<unknown> }> = [];
  let settle: { resolve: (value: unknown) => void; reject: (reason?: unknown) => void };
  let initializing: Promise<unknown>;

  const resetInitializing = () => {
    initializing = new Promise<unknown>((resolve, reject) => {
      settle = { resolve, reject };
    });
  };
  resetInitializing();

  const client: LspClientLike = {
    connect: (transport) => {
      events.push('connect');
      connectCalls.push({ transport, promise: initializing });
      return initializing;
    },
    disconnect: () => {
      events.push('disconnect');
      resetInitializing();
    },
    plugin: () => [] as unknown as Extension,
  };

  return {
    client,
    events,
    connectCalls,
    resolve: () => settle.resolve(undefined),
    reject: (reason?: unknown) => settle.reject(reason),
    currentPromise: () => initializing,
  };
};

type RetryHandle = FakeHandle & { onClose: (() => void) | null };

const createRealisticHarness = (overrides: Partial<LspConnectionOptions> = {}) => {
  const scheduler = createScheduler();
  const realistic = createRealisticFakeClient();
  const handles: RetryHandle[] = [];
  const connection = new LspConnection({
    directory: '/repo',
    serverId: 'typescript',
    openTransport: async (onClose) => {
      const handle = createHandle() as RetryHandle;
      handle.onClose = onClose;
      handles.push(handle);
      return handle;
    },
    createClient: () => realistic.client,
    schedule: scheduler.schedule,
    ...overrides,
  });
  return { connection, scheduler, handles, ...realistic };
};

describe('LspConnection', () => {
  test('returns a plugin extension per acquire with the given file URI and language id', async () => {
    const harness = createHarness();

    const first = harness.connection.acquire('file:///repo/a.ts', 'typescript');
    const second = harness.connection.acquire('file:///repo/b.tsx', 'typescriptreact');
    await flush();

    expect(harness.pluginCalls).toHaveLength(2);
    expect(harness.pluginCalls[0]).toMatchObject({
      fileUri: 'file:///repo/a.ts',
      languageId: 'typescript',
    });
    expect(harness.pluginCalls[1]).toMatchObject({
      fileUri: 'file:///repo/b.tsx',
      languageId: 'typescriptreact',
    });
    expect(first).toBe(harness.pluginCalls[0].extension);
    expect(second).toBe(harness.pluginCalls[1].extension);
    expect(harness.connection.refs).toBe(2);
    expect(harness.openTransportCalls()).toBe(1);
  });

  test('forwards acquire options to the client plugin', async () => {
    const harness = createHarness();

    const extension = harness.connection.acquire('file:///repo/a.ts', 'typescript', { priority: 4 });
    await flush();

    expect(harness.pluginCalls).toHaveLength(1);
    expect(harness.pluginCalls[0].fileUri).toBe('file:///repo/a.ts');
    expect(harness.pluginCalls[0].languageId).toBe('typescript');
    expect(harness.pluginCalls[0].options).toEqual({ priority: 4 });
    expect(extension).toBe(harness.pluginCalls[0].extension);
  });

  test('forwards each acquire options independently while sharing one connection', async () => {
    const harness = createHarness();

    harness.connection.acquire('file:///repo/a.ts', 'typescript', { priority: 3 });
    harness.connection.acquire('file:///repo/a.ts', 'typescript', { priority: 2 });
    await flush();

    expect(harness.pluginCalls.map((call) => call.options)).toEqual([
      { priority: 3 },
      { priority: 2 },
    ]);
    expect(harness.connection.refs).toBe(2);
    expect(harness.openTransportCalls()).toBe(1);
  });

  test('moves idle -> connecting -> connected only after the connect promise resolves', async () => {
    const harness = createHarness();
    expect(harness.connection.state).toBe('idle');

    harness.connection.acquire('file:///repo/a.ts', 'typescript');
    await flush();

    expect(harness.connection.state).toBe('connecting');
    expect(harness.connectCalls).toHaveLength(1);

    // The connected transport is wrapped (initialize options + workspace
    // folders), so it is no longer the handle transport object itself; it must
    // still delegate everything to it.
    const connectedTransport = harness.connectCalls[0].transport;
    const handle = harness.handles[0];
    expect(connectedTransport).toBeDefined();

    const message = '{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{}}';
    connectedTransport.send(message);
    expect(handle.sent).toEqual([message]);

    const handler = () => undefined;
    connectedTransport.subscribe(handler);
    expect(handle.subscribed).toEqual([handler]);
    connectedTransport.unsubscribe(handler);
    expect(handle.unsubscribed).toEqual([handler]);

    harness.connectCalls[0].deferred.resolve(undefined);
    await flush();

    expect(harness.connection.state).toBe('connected');
  });

  test('refcounts acquires and schedules the idle close only after the last release', async () => {
    const harness = createHarness();
    harness.connection.acquire('file:///repo/a.ts', 'typescript');
    harness.connection.acquire('file:///repo/b.ts', 'typescript');
    await flush();
    harness.connectCalls[0].deferred.resolve(undefined);
    await flush();

    expect(harness.connection.refs).toBe(2);
    expect(harness.openTransportCalls()).toBe(1);
    expect(harness.scheduler.pending()).toHaveLength(0);

    harness.connection.release();
    expect(harness.connection.refs).toBe(1);
    expect(harness.scheduler.pending()).toHaveLength(0);

    harness.connection.release();
    expect(harness.connection.refs).toBe(0);
    expect(harness.scheduler.pending()).toHaveLength(1);
    expect(harness.scheduler.pending()[0].delayMs).toBe(30_000);
  });

  test('honors a custom idleCloseMs', async () => {
    const harness = createHarness({ idleCloseMs: 5_000 });
    harness.connection.acquire('file:///repo/a.ts', 'typescript');
    await flush();
    harness.connectCalls[0].deferred.resolve(undefined);
    await flush();

    harness.connection.release();

    expect(harness.scheduler.pending()).toHaveLength(1);
    expect(harness.scheduler.pending()[0].delayMs).toBe(5_000);
  });

  test('disposes through the scheduler when the idle close runs', async () => {
    const harness = createHarness();
    harness.connection.acquire('file:///repo/a.ts', 'typescript');
    await flush();
    harness.connectCalls[0].deferred.resolve(undefined);
    await flush();

    harness.connection.release();
    expect(harness.scheduler.pending()).toHaveLength(1);

    harness.scheduler.runNext();
    await flush();

    expect(harness.connection.state).toBe('disposed');
    expect(harness.connection.refs).toBe(0);
    expect(harness.handles[0].closeCount).toBe(1);
    expect(harness.disconnectCount()).toBe(1);
  });

  test('a new acquire during the idle window cancels the close', async () => {
    const harness = createHarness();
    harness.connection.acquire('file:///repo/a.ts', 'typescript');
    await flush();
    harness.connectCalls[0].deferred.resolve(undefined);
    await flush();

    harness.connection.release();
    expect(harness.scheduler.pending()).toHaveLength(1);

    harness.connection.acquire('file:///repo/a.ts', 'typescript');

    expect(harness.connection.refs).toBe(1);
    expect(harness.scheduler.pending()).toHaveLength(0);
    expect(harness.openTransportCalls()).toBe(1);
    expect(harness.connection.state).toBe('connected');
  });

  test('revives a connection disposed by the idle close when it is acquired again', async () => {
    const harness = createHarness();
    const firstExtension = harness.connection.acquire('file:///repo/a.ts', 'typescript');
    await flush();
    harness.connectCalls[0].deferred.resolve(undefined);
    await flush();
    expect(harness.connection.state).toBe('connected');

    harness.connection.release();
    harness.scheduler.runNext();
    await flush();
    expect(harness.connection.state).toBe('disposed');
    expect(harness.openTransportCalls()).toBe(1);

    const revivedExtension = harness.connection.acquire('file:///repo/a.ts', 'typescript');
    await flush();

    expect(harness.connection.refs).toBe(1);
    expect(harness.connection.state).not.toBe('disposed');
    expect(harness.openTransportCalls()).toBe(2);
    expect(harness.connectCalls).toHaveLength(2);
    expect(harness.handles).toHaveLength(2);
    // The revived connection starts a fresh connect cycle, not a stale state.
    expect(harness.connection.state).toBe('connecting');
    // The revived connection resolves a workspace file through a new client
    // and hands out the new plugin extension rather than reusing the old one.
    expect(harness.createClientCalls()).toBe(2);
    expect(revivedExtension).toBe(harness.pluginCalls[1].extension);
    expect(revivedExtension).not.toBe(firstExtension);

    harness.connectCalls[1].deferred.resolve(undefined);
    await flush();
    expect(harness.connection.state).toBe('connected');
  });

  test('retries with backoff when connect rejects and reuses the same client', async () => {
    const harness = createHarness();
    harness.connection.acquire('file:///repo/a.ts', 'typescript');
    await flush();
    expect(harness.connectCalls).toHaveLength(1);

    harness.connectCalls[0].deferred.reject(new Error('connect failed'));
    await flush();

    expect(harness.connection.state).toBe('disconnected');
    expect(harness.scheduler.pending()).toHaveLength(1);
    expect(harness.scheduler.pending()[0].delayMs).toBe(1_000);

    harness.scheduler.runNext();
    await flush();

    expect(harness.openTransportCalls()).toBe(2);
    expect(harness.connectCalls).toHaveLength(2);
    expect(harness.handles).toHaveLength(2);
    expect(harness.createClientCalls()).toBe(1);
  });

  test('doubles the retry delay and caps it at maxRetryDelayMs', async () => {
    const harness = createHarness({ maxRetryDelayMs: 5_000 });
    harness.connection.acquire('file:///repo/a.ts', 'typescript');
    await flush();

    const delays: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const call = harness.connectCalls[attempt];
      expect(call).toBeDefined();
      call.deferred.reject(new Error('connect failed'));
      await flush();

      const [task] = harness.scheduler.pending();
      expect(task).toBeDefined();
      delays.push(task.delayMs);

      harness.scheduler.runNext();
      await flush();
    }

    expect(delays).toEqual([1_000, 2_000, 4_000, 5_000, 5_000]);
  });

  test('a retry after a rejected initialize stays connecting until the retry promise resolves', async () => {
    const harness = createRealisticHarness();
    harness.connection.acquire('file:///repo/a.ts', 'typescript');
    await flush();
    expect(harness.connectCalls).toHaveLength(1);

    harness.reject(new Error('initialize failed'));
    await flush();
    expect(harness.connection.state).toBe('disconnected');

    harness.scheduler.runNext();
    await flush();

    expect(harness.connectCalls).toHaveLength(2);
    // The retry must not observe the already-rejected initialization promise.
    expect(harness.connection.state).toBe('connecting');
    expect(harness.connectCalls[1].promise).not.toBe(harness.connectCalls[0].promise);
    expect(harness.events).toEqual(['connect', 'disconnect', 'connect']);

    harness.resolve();
    await flush();
    expect(harness.connection.state).toBe('connected');
  });

  test('a retry after a transport drop stays connecting until the new initialize resolves', async () => {
    const harness = createRealisticHarness();
    harness.connection.acquire('file:///repo/a.ts', 'typescript');
    await flush();
    harness.resolve();
    await flush();
    expect(harness.connection.state).toBe('connected');

    harness.handles[0].onClose?.();
    await flush();
    expect(harness.connection.state).toBe('disconnected');
    expect(harness.scheduler.pending()).toHaveLength(1);

    harness.scheduler.runNext();
    await flush();

    expect(harness.connectCalls).toHaveLength(2);
    // The retry must not be marked connected from the previous, resolved promise.
    expect(harness.connection.state).toBe('connecting');
    expect(harness.connectCalls[1].promise).not.toBe(harness.connectCalls[0].promise);
    expect(harness.events).toEqual(['connect', 'disconnect', 'connect']);

    harness.resolve();
    await flush();
    expect(harness.connection.state).toBe('connected');
  });

  test('dispose cancels timers, closes the transport, disconnects the client, and clears refs', async () => {
    const harness = createHarness();
    harness.connection.acquire('file:///repo/a.ts', 'typescript');
    await flush();
    harness.connectCalls[0].deferred.reject(new Error('connect failed'));
    await flush();
    expect(harness.scheduler.pending()).toHaveLength(1);

    harness.connection.dispose();

    expect(harness.connection.state).toBe('disposed');
    expect(harness.connection.refs).toBe(0);
    expect(harness.scheduler.pending()).toHaveLength(0);
    expect(harness.handles[0].closeCount).toBe(1);
    expect(harness.disconnectCount()).toBe(1);
  });
});
