import { afterEach, describe, expect, test } from 'bun:test';
// @ts-expect-error The real host is plain JavaScript.
import { createHostHandshake } from '../../../../web/server/lib/relay/e2ee.js';
import { page } from '@/test-kit/dom';
import { exportPublicKeyJwk, generateEcdhKeyPair, type FrameDecryptor, type FrameEncryptor } from './crypto';
import { TunnelFrameType as Frame, type TunnelFrameTypeValue } from './protocol';
import {
  createFragmentAssembler, decodeFrameBatch, decodeTunnelFrame, encodeFragmentedMessage, encodeFrameBatch, encodeJsonPayload, encodeTunnelFrame,
} from './tunnel-codec';
import { createRelayTunnelClient, type RelayTunnelClient, type RelayTunnelClientOptions, type RelayTunnelWebSocket } from './tunnel-client';

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (what: () => unknown) => {
  for (let tries = 0; !what(); tries += 1) {
    if (tries > 200) throw new Error(`Still waiting for: ${what}`);
    await wait(5);
  }
};

type Seen = { type: number; id: number; text: string };
type Connection = {
  url: URL;
  /** Tunnel frames the host read, in order. */
  seen: Seen[];
  /** Encrypted messages from the client. The relay bills by these. */
  messages: number;
  reply: (type: TunnelFrameTypeValue, id: number, payload?: string | object) => void;
  sendText: (data: string) => void;
  sendRaw: (data: Uint8Array) => void;
  drop: (code: number) => void;
};
type HostOptions = { silent?: boolean; deaf?: boolean; batch?: boolean; answerHelloAfter?: number };

let clients: RelayTunnelClient[] = [];
afterEach(() => {
  clients.forEach((client) => client.close());
  clients = [];
  page.visibilityState = 'visible';
});

/** A client and the host at the other end of its relay, speaking the real protocol over memory. */
const connect = async (host: HostOptions = {}, options: Partial<RelayTunnelClientOptions> = {}) => {
  const keys = await generateEcdhKeyPair();
  const connections: Connection[] = [];

  const dial = (url: string): RelayTunnelWebSocket => {
    const handshake = createHostHandshake(keys.privateKey, { batch: host.batch });
    const assembler = createFragmentAssembler();
    let encryptor: FrameEncryptor | undefined;
    let decryptor: FrameDecryptor | undefined;
    let batched = false;
    let sending = Promise.resolve();
    let reading = Promise.resolve();
    let answered: Promise<unknown> | undefined;
    const requests = new Map<number, { path: string; body: string }>();
    const open = () => wire.readyState === 1;
    const deliver = (data: string | Uint8Array) => queueMicrotask(() => {
      if (open()) wire.onmessage?.({ data: typeof data === 'string' ? data : data.slice().buffer as ArrayBuffer });
    });
    const drop = (code: number) => {
      if (!open()) return;
      (wire as { readyState: number }).readyState = 3;
      queueMicrotask(() => wire.onclose?.({ code, reason: '' }));
    };
    const send = (frame: Uint8Array) => {
      sending = sending.then(async () => deliver(await encryptor!.encrypt(batched ? encodeFrameBatch([frame]) : frame)));
    };
    const it: Connection = {
      url: new URL(url), seen: [], messages: 0, drop, sendText: deliver, sendRaw: deliver,
      reply: (type, id, payload = '') => send(encodeTunnelFrame(type, id, typeof payload === 'string' ? bytes(payload) : encodeJsonPayload(payload))),
    };
    connections.push(it);

    const respond = (id: number, { path, body }: { path: string; body: string }) => {
      if (path === '/silent') return;
      if (path === '/aborts') return it.reply(Frame.StreamAbort, id, { reason: 'upstream gone' });
      if (path === '/no-head') return it.reply(Frame.StreamEnd, id);
      if (path === '/bad-head') return it.reply(Frame.HttpResponse, id, { status: 'fine' });
      it.reply(Frame.HttpResponse, id, { status: path === '/empty' ? 204 : 200, headers: { 'x-path': path } });
      if (path === '/empty') return;
      if (path === '/stays-open') return it.reply(Frame.HttpBody, id, 'first;');
      for (const part of path === '/parts' ? ['a;', 'b;', 'c;'] : [body || 'ok']) it.reply(Frame.HttpBody, id, part);
      it.reply(Frame.StreamEnd, id);
    };
    const read = (raw: Uint8Array) => {
      const frame = decodeTunnelFrame(raw);
      const whole = frame.frameType === Frame.WsText || frame.frameType === Frame.WsBinary ? assembler.push(frame) : frame.payload;
      if (!whole) return;
      const id = frame.streamId;
      const seen = { type: frame.frameType, id, text: text(whole) };
      it.seen.push(seen);
      if (host.silent) return;
      if (seen.type === Frame.Ping) it.reply(Frame.Pong, id);
      if (seen.type === Frame.HttpRequest) requests.set(id, { path: JSON.parse(seen.text).path, body: '' });
      if (seen.type === Frame.HttpBody) requests.get(id)!.body += seen.text;
      if (seen.type === Frame.StreamEnd) respond(id, requests.get(id)!);
      if (seen.type === Frame.WsOpen) it.reply(Frame.WsOpened, id, {});
      if (seen.type === Frame.WsText || seen.type === Frame.WsBinary) {
        for (const part of encodeFragmentedMessage(seen.type, id, whole)) send(part);
      }
    };
    const wire: RelayTunnelWebSocket = {
      readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null,
      close: () => drop(1000),
      send: (data) => {
        if (!open() || host.deaf) return;
        if (typeof data !== 'string') it.messages += 1;
        const copy = typeof data === 'string' ? data : new Uint8Array(data as ArrayBuffer).slice();
        reading = reading.then(async () => {
          if (typeof copy !== 'string') {
            const plain = await decryptor!.decrypt(copy);
            return (batched ? decodeFrameBatch(plain) : [plain]).forEach(read);
          }
          await (answered ??= wait(host.answerHelloAfter ?? 0));
          const action = await handshake.handleText(copy);
          if (action.type === 'established') {
            ({ encryptor, decryptor } = action.channel);
            batched = action.batch;
            if (action.replyText) deliver(action.replyText);
          } else if (action.type === 'send-text' && action.text) deliver(action.text);
        });
      },
    };
    queueMicrotask(() => wire.onopen?.());
    return wire;
  };

  const client = createRelayTunnelClient({
    relayUrl: 'wss://relay.test/ws', serverId: 'server-1', hostEncPubJwk: await exportPublicKeyJwk(keys.publicKey),
    helloRetryMs: 20, pingIntervalMs: 60_000, reconnectBaseDelayMs: 10, reconnectMaxDelayMs: 20, hiddenOrOfflineMaxDelayMs: 20,
    batchWindowMs: 20, ...options, createWireSocket: dial,
  });
  clients.push(client);
  return { client, connections, connected: () => until(() => client.getStatus().state === 'connected') };
};

const frames = (connection: Connection, type: number) => connection.seen.filter((frame) => frame.type === type);
/** Records what happens on a tunnelled socket. */
const watch = (socket: RelayTunnelWebSocket) => {
  const events: unknown[] = [];
  socket.onopen = () => events.push('open');
  socket.onerror = () => events.push('error');
  socket.onclose = ({ code, reason }) => events.push([code, reason]);
  socket.onmessage = ({ data }) => events.push(data);
  return events;
};
const openSocket = async (client: RelayTunnelClient, protocols?: string[]) => {
  const socket = client.openWebSocket('/events?x=1', protocols);
  const events = watch(socket);
  await until(() => events.length > 0);
  return { socket, events };
};
const wake = (type = 'pichamber:system-resume') => window.dispatchEvent(new Event(type));

describe('requests through the tunnel', () => {
  test('dials the relay as this server’s client', async () => {
    const { connections } = await connect({}, { relayUrl: 'wss://relay.test/ws?kept=1', serverId: 'server/a b', grant: 'pair me' });
    await until(() => connections.length);
    expect(Object.fromEntries(connections[0].url.searchParams)).toEqual({ kept: '1', v: '1', role: 'client', serverId: 'server/a b', grant: 'pair me' });
  });

  test('several at once each get their own answer', async () => {
    const { client, connections } = await connect();
    const answers = await Promise.all([
      client.fetch('/health?deep=1', { headers: { 'x-a': 'b' } }), client.fetch('/parts'),
      client.fetch('/echo', { method: 'POST', body: 'payload' }), client.fetch('/empty'),
    ]);
    expect(await Promise.all(answers.map(async (answer) => [answer.status, answer.headers.get('x-path'), await answer.text()])))
      .toEqual([[200, '/health', 'ok'], [200, '/parts', 'a;b;c;'], [200, '/echo', 'payload'], [204, '/empty', '']]);
    const [head] = frames(connections[0], Frame.HttpRequest).map((frame) => JSON.parse(frame.text));
    expect(head).toMatchObject({ method: 'GET', path: '/health', query: 'deep=1', headers: { 'x-a': 'b' } });
  });

  test('a body arrives as it is sent, until the caller gives up', async () => {
    const { client, connections } = await connect();
    const giveUp = new AbortController();
    const reader = (await client.fetch('/stays-open', { signal: giveUp.signal })).body!.getReader();
    expect(text((await reader.read()).value!)).toBe('first;');
    giveUp.abort();
    await expect(reader.read()).rejects.toThrow(/abort/);

    await (await client.fetch('/stays-open')).body!.cancel();
    await until(() => frames(connections[0], Frame.StreamAbort).length === 2);
    expect(frames(connections[0], Frame.StreamAbort).map((frame) => JSON.parse(frame.text).reason)).toEqual(['aborted', 'response body cancelled']);
  });

  test('one given up before the tunnel is up is never sent', async () => {
    const { client, connections, connected } = await connect({ answerHelloAfter: 30 });
    const giveUp = new AbortController();
    const waiting = client.fetch('/health', { signal: giveUp.signal });
    const tooLate = client.fetch('/health', { signal: AbortSignal.abort() });
    await Promise.all([expect(tooLate).rejects.toThrow(/abort/), (giveUp.abort(), expect(waiting).rejects.toThrow(/abort/))]);
    await connected();
    await client.fetch('/health');
    expect(frames(connections[0], Frame.HttpRequest)).toHaveLength(1);
  });

  // The server may have run it, so sending a prompt again could start a second reply (#2425).
  test.each([['/silent', /closed/], ['/aborts', /upstream gone/], ['/no-head', /ended before/], ['/bad-head', /./]] as Array<[string, RegExp]>)(
    'a sent request lost to %s fails and is not sent again', async (path, message) => {
      const { client, connections } = await connect();
      const lost = client.fetch(path, { method: 'POST', body: '{}' }).then(() => null, (error: Error) => error);
      await until(() => connections[0] && frames(connections[0], Frame.StreamEnd).length);
      if (path === '/silent') connections[0].drop(1006);
      const error = await lost;
      expect(error?.message).toMatch(message);
    });
});

describe('sockets through the tunnel', () => {
  test('carry text and bytes of any size, and close', async () => {
    const { client, connections } = await connect();
    const { socket, events } = await openSocket(client, ['v2']);
    expect(JSON.parse(frames(connections[0], Frame.WsOpen)[0].text)).toEqual({ path: '/events', query: 'x=1', protocols: ['v2'] });
    const long = 'x'.repeat(200_000);
    socket.send(long);
    socket.send(bytes('raw'));
    socket.send(bytes('buffer').buffer as ArrayBuffer);
    await until(() => events.length === 4);
    expect(events.map((event) => (event instanceof ArrayBuffer ? text(new Uint8Array(event)) : event))).toEqual(['open', long, 'raw', 'buffer']);
    socket.close(1000, 'done');
    socket.close();
    expect([socket.readyState, events[4], events.length]).toEqual([3, [1000, 'done'], 5]);
    expect(() => socket.send('late')).toThrow(/not open/);
    await until(() => frames(connections[0], Frame.WsClose).length);
  });

  test('close when the server says so', async () => {
    const { client, connections } = await connect();
    const first = await openSocket(client);
    const second = await openSocket(client);
    const [one, two] = frames(connections[0], Frame.WsOpen).map((frame) => frame.id);
    connections[0].reply(Frame.WsClose, one, { code: 4001, reason: 'bye' });
    connections[0].reply(Frame.StreamAbort, two, { reason: 'refused' });
    await until(() => second.events.length === 3);
    expect([first.events, second.events]).toEqual([['open', [4001, 'bye']], ['open', 'error', [1006, 'refused']]]);
  });

  test('one closed while the server is still opening it is closed there too', async () => {
    const { client, connections, connected } = await connect({ silent: true });
    await connected();
    const socket = client.openWebSocket('/events');
    const events = watch(socket);
    await until(() => frames(connections[0], Frame.WsOpen).length);
    socket.close();
    await until(() => frames(connections[0], Frame.WsClose).length);
    expect(events).toEqual([[1000, '']]);
  });

  test.each([true, false])('a burst keeps its order (batching: %p)', async (batch) => {
    const { client, connections } = await connect({ batch }, { batchWindowMs: 100 });
    const { socket, events } = await openSocket(client);
    const before = connections[0].messages;
    const burst = Array.from({ length: 50 }, (_, index) => `m${index}`);
    burst.forEach((message) => socket.send(message));
    await until(() => events.length === 51);
    expect(events.slice(1)).toEqual(burst);
    // Batched, fifty frames cross the relay as a handful of messages.
    if (batch) expect(connections[0].messages - before).toBeLessThan(10);
    else expect(connections[0].messages - before).toBe(50);
  });

  test('after a quiet moment a message goes at once, as does the end of a request', async () => {
    const { client, connections } = await connect({}, { batchWindowMs: 400 });
    const { socket } = await openSocket(client);
    await wait(420);
    const sentAt = Date.now();
    socket.send('solo');
    await until(() => frames(connections[0], Frame.WsText).length);
    expect(await (await client.fetch('/echo', { method: 'POST', body: 'x' })).text()).toBe('x');
    expect(Date.now() - sentAt).toBeLessThan(300);
  });
});

describe('losing the relay', () => {
  test('ends what was open, says so, and connects again', async () => {
    const { client, connections, connected } = await connect();
    await connected();
    const states: string[] = [];
    const stop = client.subscribeStatus(({ state }) => states.push(state));
    const reader = (await client.fetch('/stays-open')).body!.getReader();
    await reader.read();
    const { events } = await openSocket(client);
    connections[0].drop(1006);
    await expect(reader.read()).rejects.toThrow(/closed/);
    // 1012 tells the event stream that the server went away and to try again.
    expect(events.slice(1)).toEqual(['error', [1012, 'relay socket closed (code 1006)']]);
    expect((await client.fetch('/health')).status).toBe(200);
    expect([connections.length, [...new Set(states)]]).toEqual([2, ['reconnecting', 'connected']]);
    states.length = 0;
    stop();
    connections[1].drop(1006);
    await until(() => connections.length === 3);
    expect(states).toEqual([]);
  });

  test.each([
    [4010, 'relay authentication failed'],
    [4002, 'relay connection replaced by another client'],
    [4029, 'relay connection limit reached'],
  ])('is final when the relay refuses with %p', async (code, lastError) => {
    const { client, connections } = await connect({ deaf: true });
    await until(() => connections.length);
    const waiting = client.fetch('/health');
    await wait(5);
    connections[0].drop(code);
    await expect(waiting).rejects.toThrow(lastError);
    wake();
    await wait(40);
    expect([client.getStatus(), connections.length]).toEqual([{ state: 'error', lastError }, 1]);
  });

  test('a host that never answers the greeting is tried again', async () => {
    const { client, connections } = await connect({ deaf: true }, { helloTimeoutMs: 20 });
    const waiting = client.fetch('/health');
    await expect(waiting).rejects.toThrow('relay handshake timeout');
    await until(() => connections.length > 1);
  });

  test('extra answers to a repeated greeting change nothing', async () => {
    const { client, connections } = await connect({ answerHelloAfter: 70 });
    const reader = (await client.fetch('/stays-open')).body!.getReader();
    await reader.read();
    connections[0].sendText(JSON.stringify({ t: 'ready', v: 1 }));
    expect((await client.fetch('/health')).status).toBe(200);
    expect(connections).toHaveLength(1);
  });

  test.each<[what: string, send: (connection: Connection) => void]>([
    ['plain text', (connection) => connection.sendText('{"anything":"plaintext"}')],
    ['a message it cannot decrypt', (connection) => connection.sendRaw(new Uint8Array(64))],
    ['a frame of no known kind', (connection) => connection.reply(99 as TunnelFrameTypeValue, 1, 'x')],
  ])('%s on an open tunnel resets it', async (_, send) => {
    const { client, connections, connected } = await connect();
    await connected();
    send(connections[0]);
    await until(() => connections.length === 2);
    expect((await client.fetch('/health')).status).toBe(200);
  });
});

describe('a tunnel that has gone quiet', () => {
  test('is checked only when idle, and replaced when nothing comes back', async () => {
    const { client, connections } = await connect({}, { pingIntervalMs: 60, pingTimeoutMs: 40 });
    const { socket } = await openSocket(client);
    for (let round = 0; round < 15; round += 1) {
      socket.send('busy');
      await wait(10);
    }
    expect(frames(connections[0], Frame.Ping)).toHaveLength(0);
    await until(() => frames(connections[0], Frame.Ping).length > 1);
    expect(connections).toHaveLength(1);

    const dead = await connect({ silent: true }, { pingIntervalMs: 30, pingTimeoutMs: 20 });
    await dead.connected();
    await until(() => dead.connections.length > 1);
    expect(frames(dead.connections[0], Frame.Ping).length).toBeGreaterThan(0);
  });

  test('is checked once after the device wakes, and replaced fast if dead', async () => {
    const { client, connections, connected } = await connect({ silent: true }, { resumeProbeTimeoutMs: 60 });
    await connected();
    const lost = client.fetch('/health');
    wake();
    wake('online');
    page.dispatchEvent(new Event('visibilitychange'));
    await expect(lost).rejects.toThrow('relay resume probe timeout');
    expect(frames(connections[0], Frame.Ping)).toHaveLength(1);
    await until(() => connections.length === 2);
  });

  test('stays when it answers the check', async () => {
    const { client, connections } = await connect({}, { resumeProbeTimeoutMs: 40 });
    await client.fetch('/health');
    page.visibilityState = 'hidden';
    page.dispatchEvent(new Event('visibilitychange'));
    await wait(10);
    expect(frames(connections[0], Frame.Ping)).toHaveLength(0);
    page.visibilityState = 'visible';
    page.dispatchEvent(new Event('visibilitychange'));
    await until(() => frames(connections[0], Frame.Ping).length);
    await wait(60);
    wake();
    await until(() => frames(connections[0], Frame.Ping).length === 2);
    expect(connections).toHaveLength(1);
  });

  test('waking does not wait out the pause before the next attempt', async () => {
    const { connections, connected } = await connect({}, { reconnectBaseDelayMs: 60_000, reconnectMaxDelayMs: 60_000 });
    await connected();
    connections[0].drop(1006);
    await wait(10);
    expect(connections).toHaveLength(1);
    wake();
    await until(() => connections.length === 2);
  });

  test('closed while the greeting is being answered, stays closed', async () => {
    const { client, connections } = await connect({ deaf: true });
    await until(() => connections.length);
    connections[0].sendText(JSON.stringify({ t: 'ready', v: 1 }));
    await Promise.resolve();
    await Promise.resolve();
    client.close();
    await wait(20);
    expect(client.getStatus().state).toBe('idle');
  });

  test('stays closed once closed', async () => {
    const { client, connections } = await connect();
    await client.fetch('/health');
    client.close();
    wake();
    wake('online');
    page.dispatchEvent(new Event('visibilitychange'));
    await expect(client.fetch('/health')).rejects.toThrow('relay tunnel closed');
    await wait(30);
    expect([connections.length, client.getStatus().state]).toEqual([1, 'idle']);
  });
});
