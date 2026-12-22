/**
 * The part of a browser WebSocket the app uses. A tunnelled socket has the
 * same shape, so callers hold one type for both; binary messages always
 * arrive as ArrayBuffer there, and `binaryType` has no effect.
 */
export interface RelayTunnelWebSocket {
  readonly readyState: number;
  binaryType?: 'blob' | 'arraybuffer';
  onopen: (() => void) | null;
  onmessage: ((event: RelayTunnelSocketMessageEvent) => void) | null;
  onerror: (() => void) | null;
  onclose: ((event: RelayTunnelSocketCloseEvent) => void) | null;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

export interface RelayTunnelSocketMessageEvent {
  data: string | ArrayBuffer;
}

export interface RelayTunnelSocketCloseEvent {
  code: number;
  reason: string;
}

export const WS_CONNECTING = 0;
export const WS_OPEN = 1;
export const WS_CLOSED = 3;

/** A browser WebSocket whose binary messages arrive as ArrayBuffer. */
export const openNativeWebSocket = (url: string, protocols?: string[]): RelayTunnelWebSocket => {
  const socket = protocols ? new WebSocket(url, protocols) : new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  return socket as unknown as RelayTunnelWebSocket;
};
