/** The part of a browser WebSocket the app uses. Binary messages arrive as ArrayBuffer. */
export interface RuntimeWebSocket {
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null;
  onerror: (() => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

/** Opens a WebSocket to the runtime. Every runtime socket (dictation, terminal, server browser) comes from here. */
export const openRuntimeWebSocket = (url: string): RuntimeWebSocket => {
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  return socket as unknown as RuntimeWebSocket;
};
