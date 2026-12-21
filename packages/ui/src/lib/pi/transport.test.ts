import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import { FakeClock, settle } from './__tests__/fake-clock';

/** One open stream, however the client opened it. */
interface Connection {
  query: Record<string, string>;
  closed: boolean;
  open: () => void;
  write: (data: string) => void;
  heartbeat: () => void;
  /** The network ends it. */
  drop: () => void;
}

type Answer = 'stream' | 'hang' | 'unreachable' | number;

/** The PiChamber server: its event stream and its health route. */
const server = {
  connections: [] as Connection[],
  /** When each stream was asked for. */
  requests: [] as number[],
  /** What the next stream requests get; the last one repeats. */
  answers: ['stream'] as Answer[],
  /** Requests that got no answer yet. */
  hanging: [] as Array<(response: Response) => void>,
  epoch: 'epoch-a',
  healthStatus: 200,
  probes: 0,
  /** Set to hold health answers until `releaseProbe`. */
  heldProbes: null as Array<() => void> | null,
  /** False when a URL token never comes back. */
  mintsTokens: true,
};

const nextAnswer = (): Answer => {
  server.requests.push(Date.now());
  return server.answers.length > 1 ? server.answers.shift()! : server.answers[0];
};
const last = () => server.connections.at(-1)!;
const releaseProbe = async (index: number) => { server.heldProbes![index](); await settle(); };

const healthResponse = () => (server.healthStatus === 200
  ? Response.json({ state: 'ready', protocolVersion: 1, capabilities: ['events.streamEpoch'], streamEpoch: server.epoch })
  : Response.json({ error: { code: 'DAEMON_UNAVAILABLE' } }, { status: server.healthStatus }));

const streamResponse = (query: Record<string, string>, signal?: AbortSignal | null): Response => new Response(new ReadableStream({
  start(controller) {
    const connection: Connection = {
      query,
      closed: false,
      open: () => undefined,
      write: (data) => { if (!connection.closed) controller.enqueue(new TextEncoder().encode(`data: ${data}\n\n`)); },
      heartbeat: () => controller.enqueue(new TextEncoder().encode('event: heartbeat\n\n')),
      drop: () => controller.close(),
    };
    signal?.addEventListener('abort', () => {
      connection.closed = true;
      try { controller.close(); } catch { /* The case already dropped it. */ }
    }, { once: true });
    server.connections.push(connection);
  },
}));

const runtimeFetch = async (path: string, init: RequestInit & { query?: Record<string, string> } = {}): Promise<Response> => {
  if (path === '/api/pi/runtime') {
    server.probes += 1;
    if (!server.heldProbes) return healthResponse();
    return new Promise((resolve) => { server.heldProbes!.push(() => resolve(healthResponse())); });
  }
  const answer = nextAnswer();
  if (answer === 'unreachable') throw new TypeError('Failed to fetch');
  if (answer === 'hang') return new Promise((resolve) => { server.hanging.push(resolve); });
  if (answer === 'stream') return streamResponse(init.query!, init.signal);
  return new Response(null, { status: answer });
};

/** EventSource and WebSocket: the client sets the `on…` handlers. */
class FakeSocket {
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  onclose?: (event: { code: number }) => void;
  private listeners = new Map<string, () => void>();
  private connection: Connection;

  constructor(url: string) {
    this.connection = {
      query: Object.fromEntries(new URL(url).searchParams),
      closed: false,
      open: () => this.onopen?.(),
      write: (data) => this.onmessage?.({ data }),
      heartbeat: () => this.listeners.get('heartbeat')?.(),
      drop: () => (url.startsWith('ws') ? this.onclose?.({ code: 1006 }) : this.onerror?.()),
    };
    server.connections.push(this.connection);
    if (nextAnswer() === 'stream') queueMicrotask(this.connection.open);
  }

  addEventListener(type: string, listener: () => void) { this.listeners.set(type, listener); }
  removeEventListener(type: string) { this.listeners.delete(type); }
  close() { this.connection.closed = true; }
}

let runtimeKey = 'runtime-a';
let native = false;
const urlOf = (scheme: string) => (path: string, query: Record<string, string>) => `${scheme}://runtime${path}?${new URLSearchParams(query)}`;

mock.module('@/lib/runtime-fetch', () => ({ runtimeFetch }));
mock.module('@/lib/runtime-auth', () => ({
  refreshRuntimeUrlAuthToken: () => (server.mintsTokens ? Promise.resolve('token') : new Promise(() => undefined)),
}));
mock.module('@/lib/runtime-switch', () => ({ getRuntimeKey: () => runtimeKey }));
mock.module('@/lib/runtime-url', () => ({ getRuntimeUrlResolver: () => ({ websocket: urlOf('ws'), sse: urlOf('http') }) }));
mock.module('@/lib/relay/runtime-socket', () => ({ openRuntimeWebSocket: (url: string) => new FakeSocket(url) }));
mock.module('@/lib/relay/runtime-tunnel', () => ({ isRelayModeActive: () => false }));
mock.module('@/lib/platform', () => ({ isCapacitorApp: () => native }));

const { createPiEventStream } = await import('./transport');
type Options = NonNullable<Parameters<typeof createPiEventStream>[1]>;

const event = (sequence: number, fields: Record<string, unknown> = {}) => JSON.stringify({
  protocolVersion: 1, kind: 'event', name: 'session.updated', sequence, sessionId: 's1', directory: '/work', payload: {}, ...fields,
});

/** Open a stream and write down everything it tells its owner. */
const watch = async (options: Options = {}) => {
  const seen = { events: [] as number[], epochs: [] as string[], disconnects: [] as string[], healthy: 0, authRequired: 0 };
  const stream = createPiEventStream({
    onEvent: (received) => seen.events.push(received.sequence),
    onEpochChange: (epoch) => seen.epochs.push(epoch),
    onDisconnect: (reason) => seen.disconnects.push(reason),
    onReconnect: () => { seen.healthy += 1; },
    onAuthRequired: () => { seen.authRequired += 1; },
  }, { sessionId: 's1', fromSequence: 7, streamEpoch: 'epoch-a', reconnectDelayMs: 0, ...options });
  await settle();
  const send = async (...frames: string[]) => { frames.forEach((frame) => last().write(frame)); await settle(); };
  /** Drop the stream on purpose and wait for the next one. */
  const resubscribe = async () => { stream.reconnect(); await clock.advance(1_000); };
  return { stream, seen, send, resubscribe };
};

const kinds = {
  'a fetched stream': {},
  'a native EventSource': { native: true },
  'a WebSocket': { transport: 'ws' },
} as const;

/** Options for one kind of connection; switches the app to native if needed. */
const kindOptions = (kind: keyof typeof kinds): Options => {
  const chosen: { native?: boolean; transport?: 'ws' } = kinds[kind];
  native = chosen.native === true;
  return chosen.transport ? { transport: chosen.transport } : {};
};

let clock: FakeClock;
const globals = globalThis as Record<string, unknown>;
const original = { window: globals.window, document: globals.document, EventSource: globals.EventSource, random: Math.random };

beforeEach(() => {
  Object.assign(server, {
    connections: [], requests: [], answers: ['stream'], hanging: [], epoch: 'epoch-a', healthStatus: 200, probes: 0, heldProbes: null, mintsTokens: true,
  });
  runtimeKey = 'runtime-a';
  native = false;
  globals.window = new EventTarget();
  globals.document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  globals.EventSource = FakeSocket;
  Math.random = () => 0;
  clock = new FakeClock();
  clock.install();
});

afterEach(() => {
  clock.uninstall();
  const { random, ...saved } = original;
  Object.assign(globals, saved);
  Math.random = random;
});

describe('a stream', () => {
  for (const kind of Object.keys(kinds) as Array<keyof typeof kinds>) {
    test(`over ${kind} joins at the owner's cursor and resumes after the last event it got`, async () => {
      const { stream, seen, send } = await watch(kindOptions(kind));
      expect(last().query).toEqual({ capabilities: 'events.streamEpoch', sessionId: 's1', fromSequence: '7', streamEpoch: 'epoch-a' });
      await send(event(8), 'not json', event(9, { name: 'unknown' }));
      expect(seen.events).toEqual([8]);

      stream.reconnect();
      await clock.advance(0);
      expect(server.connections.map((connection) => connection.closed)).toEqual([true, false]);
      expect(last().query.fromSequence).toBe('8');
      // What the closed stream still had in the pipe comes again on the new one.
      server.connections[0].write(event(9));
      await send(event(9));
      expect(seen.events).toEqual([8, 9]);

      stream.dispose();
      expect(last().closed).toBe(true);
      await clock.advance(120_000);
      expect(server.connections).toHaveLength(2);
      expect(clock.pending).toBe(0);
    });
  }

  test('asks for no replay before any epoch is known, and takes the first one it sees', async () => {
    const { seen, send, resubscribe } = await watch({ sessionId: undefined, fromSequence: undefined, streamEpoch: undefined });
    expect(last().query).toEqual({ capabilities: 'events.streamEpoch' });
    await send(event(3, { streamEpoch: 'epoch-a' }));
    expect(seen).toMatchObject({ events: [3], epochs: ['epoch-a'] });
    expect(server.probes).toBe(0);
    await resubscribe();
    expect(last().query).toMatchObject({ fromSequence: '3', streamEpoch: 'epoch-a' });
  });

  test('ends with the owner\'s signal', async () => {
    const owner = new AbortController();
    await watch({ signal: owner.signal });
    owner.abort();
    expect(last().closed).toBe(true);
    await clock.advance(60_000);
    expect(server.connections).toHaveLength(1);
  });

  test('delivers nothing and stays down once the app has moved to another server', async () => {
    const { seen, send } = await watch({ runtimeKey: 'runtime-a' });
    runtimeKey = 'runtime-b';
    await send(event(8));
    await clock.advance(60_000);
    expect(seen).toMatchObject({ events: [], disconnects: ['runtime-change'] });
    expect(server.connections).toHaveLength(1);
  });
});

describe('a stream that breaks', () => {
  for (const [kind, situation, answer, wait, reason] of [
    ['a fetched stream', 'the server is failing', 503, 0, 'sse-status-503'],
    ['a fetched stream', 'the network is down', 'unreachable', 0, 'sse-error:Failed to fetch'],
    ['a fetched stream', 'the server never answers', 'hang', 10_000, 'sse-setup-timeout'],
    ['a native EventSource', 'it never opens', 'hang', 10_000, 'sse-setup-timeout'],
    ['a WebSocket', 'it never opens', 'hang', 2_000, 'ws-ready-timeout'],
  ] as const) {
    test(`is tried again, not taken for a lost login, when ${situation} (${kind})`, async () => {
      server.answers = [answer, 'stream'];
      const { seen, send } = await watch({ ...kindOptions(kind), reconnectDelayMs: undefined });
      await clock.advance(wait);
      expect(seen.disconnects).toEqual([reason]);
      // An answer after the deadline belongs to a given-up attempt.
      server.hanging[0]?.(streamResponse({}));
      server.connections.at(0)?.write(event(99));
      await clock.advance(250);
      await send(event(8));
      expect(seen).toMatchObject({ events: [8], authRequired: 0, disconnects: [reason] });
    });
  }

  for (const [kind, reason] of [
    ['a fetched stream', 'sse-eof'], ['a native EventSource', 'sse-error'], ['a WebSocket', 'ws-close-1006'],
  ] as const) {
    test(`is opened again when ${kind} drops or goes silent`, async () => {
      const { seen, send } = await watch(kindOptions(kind));
      last().drop();
      await clock.advance(0);
      expect(server.connections).toHaveLength(2);
      await send(event(8));
      await clock.advance(20_000);
      // A heartbeat counts as life; a WebSocket has only its events.
      last().heartbeat();
      if (kind === 'a WebSocket') await send(event(9));
      await clock.advance(20_000);
      expect(seen.disconnects).toEqual([reason]);
      await clock.advance(10_000);
      expect(seen.disconnects).toEqual([reason, 'heartbeat-timeout']);
      expect(server.connections[1].closed).toBe(true);
    });
  }

  test('is opened again when it opens and then never says anything', async () => {
    const { seen } = await watch(kindOptions('a fetched stream'));
    await clock.advance(29_000);
    expect(seen.disconnects).toEqual([]);
    await clock.advance(1_000);
    expect(seen.disconnects).toEqual(['heartbeat-timeout']);
  });

  for (const [kind, reason] of [
    ['a native EventSource', 'sse-auth-token-unavailable'], ['a WebSocket', 'ws-auth-token-unavailable'],
  ] as const) {
    test(`is tried again when no token for ${kind} comes back`, async () => {
      server.mintsTokens = false;
      const { seen } = await watch(kindOptions(kind));
      await clock.advance(5_000);
      expect(seen.disconnects).toEqual([reason]);
      expect(server.connections).toHaveLength(0);
      server.mintsTokens = true;
      await clock.advance(5_500);
      expect(server.connections).toHaveLength(1);
    });
  }

  for (const [situation, isNative, status, reason] of [
    ['the stream answers 401', false, 401, 'sse-auth-401'],
    ['the stream answers 403', false, 403, 'sse-auth-403'],
    // An EventSource error has no status, so the client asks the health route.
    ['a native stream fails and health answers 401', true, 401, 'sse-auth-probe'],
  ] as const) {
    test(`stops for the login flow when ${situation}`, async () => {
      native = isNative;
      server.healthStatus = status;
      server.answers = [isNative ? 'hang' : status];
      const { stream, seen } = await watch();
      if (isNative) last().drop();
      await clock.advance(120_000);
      expect(seen).toMatchObject({ disconnects: [reason], authRequired: 1 });
      const attempts = server.connections.length;
      server.answers = ['stream'];
      stream.reconnect();
      await clock.advance(0);
      expect(server.connections).toHaveLength(attempts + 1);
    });
  }

  test('waits longer after each failure, and starts over only after 30 healthy seconds', async () => {
    server.answers = [503];
    await watch({ reconnectDelayMs: undefined });
    await clock.advance(17_750);
    const waits = () => server.requests.slice(1).map((at, index) => at - server.requests[index]);
    expect(waits()).toEqual([250, 500, 1_000, 2_000, 4_000, 5_000, 5_000]);

    server.answers = ['stream'];
    for (const [healthyFor, wait] of [[29_000, 5_000], [31_000, 250]]) {
      await clock.advance(5_000);
      last().heartbeat();
      await clock.advance(20_000);
      last().heartbeat();
      await clock.advance(healthyFor - 20_000);
      last().drop();
      const droppedAt = clock.now;
      await clock.advance(5_000);
      expect(server.requests.at(-1)! - droppedAt).toBe(wait);
    }
  });

  for (const [situation, target, type] of [
    ['the network is back', 'window', 'online'],
    ['the page is shown again', 'document', 'visibilitychange'],
  ] as const) {
    test(`waits up to a minute while hidden, and is opened at once, one time, when ${situation}`, async () => {
      const page = globals.document as { visibilityState: string };
      const wake = async () => { (globals[target] as EventTarget).dispatchEvent(new Event(type)); await settle(); };
      server.answers = [503];
      page.visibilityState = 'hidden';
      const { stream } = await watch({ reconnectDelayMs: undefined });
      await clock.advance(300_000);
      expect(server.requests.at(-1)! - server.requests.at(-2)!).toBe(60_000);

      const attempts = server.requests.length;
      await wake();
      expect(server.requests).toHaveLength(attempts);
      page.visibilityState = 'visible';
      server.answers = ['stream'];
      await wake();
      await wake();
      expect(server.requests).toHaveLength(attempts + 1);
      stream.dispose();
      await wake();
      expect(server.requests).toHaveLength(attempts + 1);
    });
  }

  test('on a phone that slept, is replaced without telling anyone it was gone', async () => {
    native = true;
    const { stream, seen, send } = await watch();
    // Open is not proof of life: only a heartbeat or an event is.
    expect(seen.healthy).toBe(0);
    last().heartbeat();
    expect(seen.healthy).toBe(1);
    await send(event(8));
    const resume = () => (globals.window as EventTarget).dispatchEvent(new Event('pichamber:system-resume'));
    resume();
    resume();
    await clock.advance(0);
    expect(server.connections.map((connection) => connection.closed)).toEqual([true, false]);
    expect(last().query.fromSequence).toBe('8');
    expect(seen.disconnects).toEqual([]);
    stream.dispose();
    resume();
    await clock.advance(60_000);
    expect(server.connections).toHaveLength(2);
  });
});

// A restarted daemon numbers its events from the start again under a new
// epoch. A frame alone does not prove that: it may be a late one from before.
describe('a daemon that restarts', () => {
  const restarted = (sequence: number) => event(sequence, { streamEpoch: 'epoch-b' });

  test('is believed once the health route confirms it, and its old events are dropped', async () => {
    const { seen, send, resubscribe } = await watch();
    server.epoch = 'epoch-b';
    await send(restarted(2));
    expect(seen).toMatchObject({ events: [2], epochs: ['epoch-b'] });
    await send(event(9, { streamEpoch: 'epoch-a' }), restarted(3));
    expect(seen.events).toEqual([2, 3]);
    expect(server.probes).toBe(1);
    await resubscribe();
    expect(last().query).toMatchObject({ streamEpoch: 'epoch-b', fromSequence: '3' });
  });

  test('is not believed when the health route says otherwise, and the stream goes on', async () => {
    const { seen, send } = await watch();
    await send(restarted(99), restarted(100));
    await send(restarted(101), event(8, { streamEpoch: 'epoch-a' }));
    expect(seen).toMatchObject({ events: [8], epochs: [], disconnects: [] });
    expect(server.probes).toBe(1);
  });

  for (const [situation, status, reason, authRequired, attempts] of [
    ['cannot say', 503, 'epoch-unverified', 0, 2],
    ['refuses this client', 401, 'sse-auth-probe', 1, 1],
  ] as const) {
    test(`is not believed when the health route ${situation}`, async () => {
      const { seen, send } = await watch();
      server.healthStatus = status;
      await send(restarted(2));
      await clock.advance(0);
      expect(seen).toMatchObject({ events: [], epochs: [], disconnects: [reason], authRequired });
      expect(server.connections).toHaveLength(attempts);
    });
  }

  test('is noticed on the next connection even when it has nothing to send', async () => {
    const { seen, resubscribe } = await watch();
    expect(server.probes).toBe(0);
    server.epoch = 'epoch-b';
    await resubscribe();
    expect(seen.epochs).toEqual(['epoch-b']);
    await resubscribe();
    expect(seen.epochs).toEqual(['epoch-b']);
    // The old cursor means nothing to the new daemon.
    expect(last().query).toEqual({ capabilities: 'events.streamEpoch', sessionId: 's1', streamEpoch: 'epoch-b' });
  });

  for (const [situation, status] of [['the same daemon', 200], ['a daemon that cannot be checked', 503]] as const) {
    test(`is not made up when the next connection reaches ${situation}`, async () => {
      const { seen, resubscribe } = await watch();
      server.healthStatus = status;
      await resubscribe();
      await resubscribe();
      expect(seen.epochs).toEqual([]);
      expect(last().query).toMatchObject({ streamEpoch: 'epoch-a', fromSequence: '7' });
    });
  }

  // Its first frame is often its only one, and lands while the check still runs.
  for (const [situation, status, probes] of [
    ['confirms the restart', 200, 1],
    ['fails, by a check of its own', 503, 2],
  ] as const) {
    test(`has a frame that arrived during the check delivered when the check ${situation}`, async () => {
      const { seen, send, resubscribe } = await watch();
      server.heldProbes = [];
      server.epoch = 'epoch-b';
      await resubscribe();
      await send(restarted(1));
      expect(seen.events).toEqual([]);
      server.healthStatus = status;
      await releaseProbe(0);
      server.healthStatus = 200;
      if (probes === 2) await releaseProbe(1);
      expect(server.probes).toBe(probes);
      expect(seen).toMatchObject({ events: [1], epochs: ['epoch-b'] });
    });
  }

  test('is still noticed when a check for an earlier connection was in the way', async () => {
    const { seen, resubscribe } = await watch();
    server.heldProbes = [];
    server.epoch = 'epoch-b';
    await resubscribe();
    await resubscribe();
    expect(server.probes).toBe(1);
    await releaseProbe(0);
    expect(seen.epochs).toEqual([]);
    expect(server.probes).toBe(2);
    await releaseProbe(1);
    expect(seen.epochs).toEqual(['epoch-b']);
  });
});

test('events of a sandboxed project\'s own daemon move only their own cursor', async () => {
  const { seen, send, resubscribe } = await watch({ cursor: 'cursor-0' });
  expect(last().query.cursor).toBe('cursor-0');
  const project = (sequence: number, cursor: string) => event(sequence, { sessionId: 'box', streamEpoch: 'epoch-box', stream: 'box-stream', cursor });
  await send(
    event(8, { streamEpoch: 'epoch-a' }), project(500, 'cursor-1'), event(0, { name: 'session.moved' }), project(501, 'cursor-2'),
  );
  expect(seen).toMatchObject({ events: [8, 500, 0, 501], epochs: [], disconnects: [] });
  expect(server.probes).toBe(0);
  await resubscribe();
  expect(last().query).toMatchObject({ fromSequence: '8', streamEpoch: 'epoch-a', cursor: 'cursor-2' });
});
