import { describe, expect, test } from 'bun:test';
import { createWebSocketTransport, type LspSocketLike } from './transport';

type SocketListener = (event: unknown) => void;

const createEventTargetSocket = (readyState = 1) => {
  const listeners = new Map<string, SocketListener[]>();
  const sent: string[] = [];
  const socket: LspSocketLike = {
    readyState,
    send: (data) => {
      sent.push(data);
    },
    close: () => undefined,
    addEventListener: (type, listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    removeEventListener: (type, listener) => {
      listeners.set(type, (listeners.get(type) ?? []).filter((entry) => entry !== listener));
    },
  };
  const emit = (type: string, event: unknown) => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };
  return { socket, sent, listeners, emit };
};

const createMinimalSocket = (readyState = 1) => {
  const sent: string[] = [];
  const socket: LspSocketLike = {
    readyState,
    send: (data) => {
      sent.push(data);
    },
    close: () => undefined,
  };
  return { socket, sent };
};

describe('createWebSocketTransport', () => {
  test('sends the raw message while the socket is open', () => {
    const { socket, sent } = createEventTargetSocket(1);
    const transport = createWebSocketTransport(socket);

    transport.send('{"jsonrpc":"2.0","id":1}');
    transport.send('second message');

    expect(sent).toEqual(['{"jsonrpc":"2.0","id":1}', 'second message']);
  });

  test('throws when the socket is not open', () => {
    for (const readyState of [0, 2, 3]) {
      const { socket, sent } = createEventTargetSocket(readyState);
      const transport = createWebSocketTransport(socket);

      expect(() => transport.send('{"jsonrpc":"2.0"}')).toThrow('LSP WebSocket is not open');
      expect(sent).toEqual([]);
    }
  });

  test('fans out incoming messages in subscription order and unsubscribes exactly one handler', () => {
    const { socket, emit } = createEventTargetSocket();
    const transport = createWebSocketTransport(socket);
    const log: string[] = [];
    const first = (value: string) => log.push(`first:${value}`);
    const second = (value: string) => log.push(`second:${value}`);

    transport.subscribe(first);
    transport.subscribe(second);

    emit('message', { data: 'one' });
    expect(log).toEqual(['first:one', 'second:one']);

    transport.unsubscribe(first);
    emit('message', { data: 'two' });
    expect(log).toEqual(['first:one', 'second:one', 'second:two']);

    transport.unsubscribe(second);
    emit('message', { data: 'three' });
    expect(log).toEqual(['first:one', 'second:one', 'second:two']);
  });

  test('installs the message listener through addEventListener when the socket supports it', () => {
    const { socket, listeners, emit } = createEventTargetSocket();
    const transport = createWebSocketTransport(socket);
    const received: string[] = [];
    transport.subscribe((value) => received.push(value));

    expect(listeners.get('message')?.length ?? 0).toBeGreaterThan(0);
    emit('message', { data: 'from-event-target' });

    expect(received).toEqual(['from-event-target']);
  });

  test('falls back to onmessage for a minimal socket', () => {
    const { socket } = createMinimalSocket();
    const transport = createWebSocketTransport(socket);
    const received: string[] = [];
    transport.subscribe((value) => received.push(value));

    expect(typeof socket.onmessage).toBe('function');
    socket.onmessage?.({ data: 'from-onmessage' });

    expect(received).toEqual(['from-onmessage']);
  });

  test('ignores non-string message data', () => {
    const { socket, emit } = createEventTargetSocket();
    const transport = createWebSocketTransport(socket);
    const received: string[] = [];
    transport.subscribe((value) => received.push(value));

    emit('message', { data: new Uint8Array([1, 2, 3]) });
    emit('message', { data: new ArrayBuffer(2) });
    emit('message', { data: null });
    emit('message', { data: undefined });

    expect(received).toEqual([]);

    emit('message', { data: 'text' });
    expect(received).toEqual(['text']);
  });
});
