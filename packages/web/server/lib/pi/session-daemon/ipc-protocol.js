import { isAbsolute } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export const SESSION_DAEMON_PROTOCOL_VERSION = 1;
export const SESSION_DAEMON_MAX_FRAME_BYTES = 16 * 1024 * 1024;

// Keep normal transcript pages well below the hard frame ceiling. The final
// encoded response contains protocol and session metadata in addition to the
// projected messages.
export const SESSION_DAEMON_MESSAGE_PAGE_TARGET_BYTES = 4 * 1024 * 1024;
export const SESSION_DAEMON_DEFAULT_MESSAGE_PAGE_LIMIT = 50;
export const SESSION_DAEMON_MAX_MESSAGE_PAGE_LIMIT = 100;

/** A failure whose `code` the daemon sends to its clients. */
export class SessionDaemonProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const invalidArgument = (message) => new SessionDaemonProtocolError('INVALID_ARGUMENT', message);

/** Whether a value can be a session id, or another id a client sends. */
export const isId = (value, maxLength = Infinity) => typeof value === 'string' && value.length > 0 && value.length <= maxLength;

/** Runs operations one at a time, in order; one that fails does not stop the next. */
export const createSerialQueue = () => {
  let tail = Promise.resolve();
  return (operation) => {
    const pending = tail.then(operation);
    tail = pending.catch(() => {});
    return pending;
  };
};

/**
 * Read the newline-separated frames a socket sends, for both ends of the IPC.
 * Reading stops once a handler destroys the socket.
 */
export const readFrames = (socket, { onFrame, onTooLarge }) => {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += decoder.write(chunk);
    while (!socket.destroyed) {
      const newline = buffer.indexOf('\n');
      const line = newline === -1 ? buffer : buffer.slice(0, newline).replace(/\r$/, '');
      if (Buffer.byteLength(line) > SESSION_DAEMON_MAX_FRAME_BYTES) {
        onTooLarge();
        return;
      }
      if (newline === -1) return;
      buffer = buffer.slice(newline + 1);
      if (line) onFrame(line);
    }
  });
};

// Lives here rather than in session-daemon.js so the server can check an
// endpoint without loading the daemon, and with it the whole Pi SDK.
export function isLocalSessionDaemonEndpoint(endpoint, platform = process.platform) {
  if (typeof endpoint !== 'string' || endpoint.length === 0) return false;

  if (platform === 'win32') {
    return /^\\\\\.\\pipe\\[^\\/]+$/.test(endpoint);
  }

  return isAbsolute(endpoint);
}
