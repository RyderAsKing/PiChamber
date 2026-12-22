import type { Transport } from '@codemirror/lsp-client';

/** The subset of WebSocket the LSP transport needs. */
export type LspSocketLike = {
  readyState: number;
  send: (data: string) => void;
  close: () => void;
  addEventListener?: (type: string, listener: (event: unknown) => void) => void;
  removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
  onopen?: ((event: unknown) => void) | null;
  onmessage?: ((event: unknown) => void) | null;
  onerror?: ((event: unknown) => void) | null;
  onclose?: ((event: unknown) => void) | null;
};

const SOCKET_OPEN = 1;

const messageData = (event: unknown): unknown =>
  typeof event === 'object' && event !== null && 'data' in event
    ? (event as { data?: unknown }).data
    : undefined;

/**
 * Wrap a WebSocket as a CodeMirror LSP transport. Incoming text frames fan out
 * to every subscriber in subscription order.
 */
export const createWebSocketTransport = (socket: LspSocketLike): Transport => {
  const handlers = new Set<(value: string) => void>();

  const dispatch = (event: unknown): void => {
    const data = messageData(event);
    if (typeof data !== 'string') return;
    for (const handler of handlers) handler(data);
  };

  if (typeof socket.addEventListener === 'function') {
    socket.addEventListener('message', dispatch);
  } else {
    socket.onmessage = dispatch;
  }

  return {
    send: (message) => {
      if (socket.readyState !== SOCKET_OPEN) {
        throw new Error('LSP WebSocket is not open');
      }
      socket.send(message);
    },
    subscribe: (handler) => {
      handlers.add(handler);
    },
    unsubscribe: (handler) => {
      handlers.delete(handler);
    },
  };
};
