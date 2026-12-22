import { settle, until } from '@/test-kit/page';
import { pass, pendingWaits } from '@/test-kit/clock';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { RelayTunnelWebSocket } from './relay/tunnel-client';
import { getTerminalTransportGeneration, resetTerminalTransport, subscribeTerminalTransportGeneration, TerminalTransport } from './terminalApi';

type Message = Record<string, unknown>;

/** The server's side of the terminal socket. */
class Server {
  network: 'up' | 'refused' | 'silent' | 'broken' = 'up';
  answersPings = true;
  signIns = 0;
  forgotten: string[] = [];
  sockets: Array<Omit<RelayTunnelWebSocket, 'readyState'> & { readyState: number; receive: (message: Message) => void }> = [];
  /** What the current socket was told, as `type session data`. */
  heard: string[] = [];

  connect(): RelayTunnelWebSocket {
    if (this.network === 'broken') throw new Error('offline');
    const encode = (message: Message) => new Uint8Array([1, ...new TextEncoder().encode(JSON.stringify({ v: 3, ...message }))]).buffer;
    this.heard = [];
    const socket: Server['sockets'][number] = {
      readyState: 0, binaryType: 'blob', onopen: null, onmessage: null, onerror: null, onclose: null,
      send: (frame) => {
        const { t, s, d } = JSON.parse(new TextDecoder().decode((frame as Uint8Array).subarray(1))) as Message;
        this.heard.push([t, s, d].filter(Boolean).join(' '));
        if (t === 'ping' && this.answersPings) queueMicrotask(() => socket.receive({ t: 'pong' }));
      },
      close: () => {
        if (socket.readyState === 3) return;
        // A connection that went dead does not say goodbye.
        const isDead = socket.readyState === 1 && !this.answersPings;
        socket.readyState = 3;
        if (!isDead) socket.onclose?.({ code: 1000, reason: '' });
      },
      receive: (message) => socket.onmessage?.({ data: encode(message) }),
    };
    this.sockets.push(socket);
    if (this.network !== 'silent') setTimeout(() => {
      if (socket.readyState !== 0) return;
      if (this.network === 'refused') { socket.close(); return; }
      socket.readyState = 1;
      socket.onopen?.();
    });
    return socket;
  }

  get open() { return this.sockets.filter(({ readyState }) => readyState < 2).length; }
  say(message: Message) { return settle(() => this.sockets.at(-1)!.receive({ s: 'one', ...message })); }
  drop() { return settle(() => this.sockets.at(-1)!.close()); }
}

let server: Server;
let transport: TerminalTransport;
/** A view of a terminal, and what it was shown. */
const watch = async (sessionId = 'one') => {
  const seen: string[] = [];
  const leave = transport.subscribe(sessionId, {
    onEvent: ({ type, data, attempt, exitCode, replayData }) => seen.push([type, data ?? attempt ?? exitCode, replayData && `(${replayData})`].filter((part) => part !== undefined).join(' ')),
    onError: (error, fatal) => seen.push(`${fatal ? 'fatal' : 'error'} ${(error as { code?: string }).code ?? error.message}`),
  });
  await settle(5);
  return { seen, leave: () => settle(leave) };
};
const device = async (visibility: string, onLine: boolean, wake?: string) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: visibility });
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: onLine });
  if (wake) await settle(() => (wake === 'visibilitychange' ? document : window).dispatchEvent(new Event(wake)));
  await settle(5);
};

beforeEach(async () => {
  await device('visible', true);
  server = new Server();
  transport = new TerminalTransport({
    refreshAuth: async () => `token-${server.signIns += 1}`,
    openSocket: () => server.connect(),
    clearUrlAuthToken: (token) => { server.forgotten.push(token ?? ''); },
  });
});
afterEach(() => transport.dispose());

describe('a terminal', () => {
  test('shows every view the same screen, each part once', async () => {
    const first = await watch();
    await server.say({ t: 'snapshot', q: 1, history: 'prompt', status: 'running' });
    const second = await watch();
    await server.say({ t: 'output', q: 2, d: ' next' });
    await server.say({ t: 'output', q: 2, d: ' again' });
    expect(first.seen).toEqual(['snapshot prompt', 'data  next']);
    expect(second.seen).toEqual(first.seen);
    expect((await watch()).seen).toEqual(['snapshot prompt next']);
    expect(server.heard).toEqual(['hello', 'attach one']);
  });

  test('shows a late view the state it is in now', async () => {
    await watch();
    await server.say({ t: 'snapshot', q: 0, history: '', status: 'running' });
    // The terminal answers this query itself, so it must not be asked again on a replay.
    await server.say({ t: 'output', q: 1, d: 'prompt\u001b[6n', r: 'prompt' });
    expect((await watch()).seen).toEqual(['snapshot prompt']);
    await server.say({ t: 'exit', q: 2, exitCode: 3 });
    const states: unknown[] = [];
    transport.subscribe('one', { onEvent: ({ status, exitCode }) => states.push([status, exitCode]) });
    await server.say({ t: 'restarted', q: 3, history: 'again' });
    transport.subscribe('one', { onEvent: ({ status, exitCode, data }) => states.push([status, exitCode, data]) });
    expect(states).toEqual([['exited', 3], ['running', undefined], ['running', undefined, 'again']]);
  });

  test('replays half a megabyte at most, never half a letter', async () => {
    await watch();
    await server.say({ t: 'snapshot', q: 0, history: '', status: 'running' });
    await server.say({ t: 'output', q: 1, d: `é${'x'.repeat(512 * 1024 - 1)}` });
    expect((await watch()).seen).toEqual([`snapshot ${'x'.repeat(512 * 1024 - 1)}`]);
  });

  test('hears of its own trouble, and all of them of the server\'s', async () => {
    const [one, two] = [await watch('one'), await watch('two')];
    await server.say({ t: 'error', code: 'SESSION_NOT_FOUND', message: 'missing', fatal: true });
    await server.say({ t: 'error', s: undefined, message: 'busy' });
    expect([one.seen, two.seen]).toEqual([['fatal SESSION_NOT_FOUND', 'error busy'], ['error busy']]);
  });

  test('forgets its screen once nothing shows it', async () => {
    const view = await watch();
    await server.say({ t: 'snapshot', q: 1, history: 'long', status: 'running' });
    await view.leave();
    expect((await watch()).seen).toEqual([]);
  });
});

describe('typing', () => {
  test('waits for the connection it shares with the view', async () => {
    transport.subscribe('one', { onEvent: () => {} });
    await settle(() => transport.write('one', 'x'));
    expect([server.signIns, server.heard]).toEqual([1, ['hello', 'attach one', 'write one x']]);
  });

  test('is dropped when the server changes under it, never sent later', async () => {
    transport.subscribe('one', { onEvent: () => {} });
    const typed = transport.write('one', 'rm -rf .');
    transport.dispose();
    await expect(typed).rejects.toThrow('Terminal runtime changed');
    await settle(5);
    expect(server.heard).toEqual([]);
  });
});

describe('one connection', () => {
  test('is kept while you switch terminals, and closed 15 s after the last', async () => {
    await (await watch('one')).leave();
    const two = await watch('two');
    expect([server.sockets.length, server.heard]).toEqual([1, ['hello', 'attach one', 'detach one', 'attach two']]);
    await two.leave();
    await pass(14_000);
    expect(server.open).toBe(1);
    await pass(1_000);
    expect([server.open, pendingWaits()]).toEqual([0, 0]);
  });

  test('attaches a terminal once when one of its views leaves before it opens', async () => {
    const leave = transport.subscribe('one', { onEvent: () => {} });
    transport.subscribe('one', { onEvent: () => {} });
    leave();
    await settle(5);
    expect(server.heard).toEqual(['hello', 'attach one']);
  });

  test('given up before it opened leaves its replacement alone', async () => {
    server.network = 'silent';
    await (await watch()).leave();
    server.network = 'up';
    const again = await watch();
    expect([again.seen, server.sockets.length, server.open]).toEqual([[], 2, 1]);
  });

  test('ends with the server it belongs to, and the page is told', async () => {
    const { seen } = await watch();
    transport.dispose();
    server.sockets[0]!.receive({ t: 'snapshot', s: 'one', q: 9, history: 'late' });
    await device('visible', true, 'online');
    await pass(120_000);
    expect([seen, server.sockets.length, server.open]).toEqual([[], 1, 0]);

    const told: number[] = [];
    const before = getTerminalTransportGeneration();
    const stop = subscribeTerminalTransportGeneration(() => told.push(getTerminalTransportGeneration()));
    resetTerminalTransport();
    stop();
    resetTerminalTransport();
    expect(told).toEqual([before + 1]);
  });
});

describe('a lost connection', () => {
  test('is tried again after 0.5, 1, 2, 4 and then every 8 seconds', async () => {
    const { seen } = await watch();
    server.network = 'refused';
    await server.drop();
    for (const wait of [500, 1_000, 2_000, 4_000, 8_000, 8_000]) {
      const tries = server.sockets.length;
      if (wait >= 1_000) await pass(wait - 1);
      expect(server.sockets.length).toBe(tries);
      await (wait >= 1_000 ? pass(1) : settle(wait + 20));
      await settle(5);
      expect(server.sockets.length).toBe(tries + 1);
    }
    expect(seen.filter((line) => line.startsWith('reconnecting'))).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => `reconnecting ${n}`));
    server.network = 'up';
    await pass(8_000);
    await settle(5);
    expect(server.heard).toEqual(['hello', 'attach one']);
    await server.drop();
    expect(seen.at(-1)).toBe('reconnecting 1');
  });

  test.each(['refused', 'broken', 'silent'] as const)('counts one that is %s, with a new sign-in', async (network) => {
    server.network = network;
    const { seen } = await watch();
    if (network === 'silent') await pass(10_000);
    expect(seen.filter((line) => line.startsWith('reconnecting'))).toEqual(['reconnecting 1']);
    expect(server.forgotten).toEqual(network === 'broken' ? [] : ['token-1']);
    server.network = 'up';
    await until(() => server.heard.length >= 2);
    expect([server.heard, server.signIns]).toEqual([['hello', 'attach one'], 2]);
  });

  test('is not looked for once no terminal is open', async () => {
    const view = await watch();
    server.network = 'refused';
    await server.drop();
    await view.leave();
    await settle(520);
    expect([server.sockets.length, pendingWaits()]).toEqual([1, 0]);
    server.network = 'up';
    expect((await watch()).seen).toEqual([]);
  });

  test.each([['hidden', true, 'visibilitychange'], ['visible', false, 'online']])('waits a minute on a device that is %s, online %p, or until %s', async (visibility, onLine, wake) => {
    await watch();
    await device(visibility, onLine);
    await server.drop();
    await pass(59_000);
    await device(visibility, onLine, 'pichamber:system-resume');
    expect(server.sockets.length).toBe(1);
    await device('visible', true, wake);
    expect([server.sockets.length, server.heard]).toEqual([2, ['hello', 'attach one']]);
  });
});

describe('a quiet connection', () => {
  const pings = () => server.heard.filter((line) => line === 'ping').length;

  test('is asked every 45 s and kept while it answers', async () => {
    const { seen } = await watch();
    await pass(45_000);
    await pass(45_000);
    await pass(11_000);
    expect([pings(), server.sockets.length, seen]).toEqual([2, 1, []]);
  });

  test.each(['pichamber:system-resume', 'online', 'visibilitychange'])('is asked at once, and once, on %s', async (wake) => {
    await watch();
    server.answersPings = false;
    await device('visible', true, wake);
    await device('visible', true, wake);
    expect(pings()).toBe(1);
    // Anything it sends will do.
    await server.say({ t: 'output', q: 1, d: 'x' });
    await pass(11_000);
    expect(server.sockets.length).toBe(1);
  });

  test('is replaced after 10 s without an answer, even if it never closes', async () => {
    const { seen } = await watch();
    server.answersPings = false;
    await pass(54_000);
    expect(seen).toEqual([]);
    await pass(1_000);
    expect(seen).toEqual(['reconnecting 1']);
    await settle(520);
    expect(server.sockets.length).toBe(2);
  });

  test('is left alone while the device is hidden', async () => {
    await watch();
    await device('hidden', true, 'visibilitychange');
    await pass(90_000);
    expect(pings()).toBe(0);
  });
});
