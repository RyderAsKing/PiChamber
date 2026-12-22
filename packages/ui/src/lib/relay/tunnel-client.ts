// Relay tunnel client: one connection to the relay carries all of the app's
// traffic to one server. When it is lost every open stream fails, and the
// app's own retries (runtime-fetch, event pipeline) recover on the next one.

import { openTunnelConnection, type TunnelConnection, type TunnelConnectionOptions } from './tunnel-connection';
import { openTunnelWebSocket, tunnelFetch } from './tunnel-stream';
import type { ActiveChannel } from './tunnel-types';
import type { RelayTunnelWebSocket } from './wire-socket';

export type {
  RelayTunnelSocketCloseEvent,
  RelayTunnelSocketMessageEvent,
  RelayTunnelWebSocket,
} from './wire-socket';

type RelayTunnelState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error';

export interface RelayTunnelStatus {
  state: RelayTunnelState;
  lastError?: string;
}

export interface RelayTunnelClientOptions extends TunnelConnectionOptions {
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  hiddenOrOfflineMaxDelayMs?: number;
}

export interface RelayTunnelClient {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  openWebSocket(pathWithQuery: string, protocols?: string[]): RelayTunnelWebSocket;
  getStatus(): RelayTunnelStatus;
  subscribeStatus(listener: (status: RelayTunnelStatus) => void): () => void;
  close(): void;
}

interface ChannelWaiter {
  resolve(channel: ActiveChannel): void;
  reject(error: Error): void;
}

const isOfflineOrHidden = (): boolean =>
  (typeof navigator !== 'undefined' && navigator.onLine === false)
  || (typeof document !== 'undefined' && document.visibilityState === 'hidden');

export const createRelayTunnelClient = (options: RelayTunnelClientOptions): RelayTunnelClient => {
  const { reconnectBaseDelayMs = 1_000, reconnectMaxDelayMs = 30_000, hiddenOrOfflineMaxDelayMs = 60_000 } = options;

  let closed = false;
  let status: RelayTunnelStatus = { state: 'idle' };
  // A plain listener set: status must not fan out through shared stores.
  const statusListeners = new Set<(next: RelayTunnelStatus) => void>();
  let connection: TunnelConnection | null = null;
  let channel: ActiveChannel | null = null;
  let failures = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let waiters: ChannelWaiter[] = [];

  const setStatus = (next: RelayTunnelStatus): void => {
    if (status.state === next.state && status.lastError === next.lastError) return;
    status = next;
    for (const listener of statusListeners) {
      try {
        listener(status);
      } catch {
        // A listener throwing must not break the tunnel.
      }
    }
  };

  const settleWaiters = (settle: (waiter: ChannelWaiter) => void): void => {
    const settled = waiters;
    waiters = [];
    settled.forEach(settle);
  };

  const connect = (): void => {
    reconnectTimer = null;
    setStatus({ state: failures === 0 ? 'connecting' : 'reconnecting' });
    connection = openTunnelConnection(options, {
      onOpen: (opened) => {
        failures = 0;
        channel = opened;
        setStatus({ state: 'connected' });
        settleWaiters((waiter) => waiter.resolve(opened));
      },
      onLost: (error, kind) => {
        connection = null;
        channel = null;
        if (kind === 'final') closed = true;
        settleWaiters((waiter) => waiter.reject(error));
        setStatus({ state: kind === 'retry' ? 'reconnecting' : 'error', lastError: error.message });
        if (closed) removeWakeListeners();
        else scheduleReconnect();
      },
    });
  };

  const scheduleReconnect = (): void => {
    failures += 1;
    // Up to 30% later than the step, so clients that lost the relay together
    // do not all come back together; much later while nobody can see it.
    const step = reconnectBaseDelayMs * 1.5 ** Math.min(failures, 8);
    const delay = Math.min(reconnectMaxDelayMs, Math.round(step * (1 + Math.random() * 0.3)));
    reconnectTimer = setTimeout(connect, isOfflineOrHidden() ? Math.max(delay, hiddenOrOfflineMaxDelayMs) : delay);
  };

  // The device or the network came back: do not wait out the pause before the
  // next attempt, and check a tunnel that only looks open.
  const onWake = (): void => {
    if (isOfflineOrHidden()) return;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      connect();
    } else {
      connection?.probe();
    }
  };

  const wakeSources: Array<[EventTarget | undefined, string]> = [
    [globalThis.document, 'visibilitychange'],
    [globalThis.window, 'online'],
    [globalThis.window, 'pichamber:system-resume'],
  ];
  const removeWakeListeners = (): void => {
    for (const [target, type] of wakeSources) target?.removeEventListener(type, onWake);
  };

  const waitForChannel = (signal?: AbortSignal): Promise<ActiveChannel> => {
    if (closed) return Promise.reject(new Error('relay tunnel closed'));
    if (channel && !channel.dead) return Promise.resolve(channel);
    return new Promise<ActiveChannel>((resolve, reject) => {
      const waiter: ChannelWaiter = { resolve, reject };
      waiters.push(waiter);
      signal?.addEventListener('abort', () => {
        waiters = waiters.filter((entry) => entry !== waiter);
        reject(new DOMException('The operation was aborted.', 'AbortError'));
      }, { once: true });
    });
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    removeWakeListeners();
    const error = new Error('relay tunnel closed');
    connection?.close(error);
    settleWaiters((waiter) => waiter.reject(error));
    setStatus({ state: 'idle' });
  };

  for (const [target, type] of wakeSources) target?.addEventListener(type, onWake);
  connect();

  return {
    fetch: (input, init) => tunnelFetch(waitForChannel, input, init),
    openWebSocket: (pathWithQuery, protocols) => openTunnelWebSocket(waitForChannel, pathWithQuery, protocols),
    getStatus: () => status,
    subscribeStatus(listener) {
      statusListeners.add(listener);
      return () => {
        statusListeners.delete(listener);
      };
    },
    close,
  };
};
