import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';

import { readFrames, SESSION_DAEMON_PROTOCOL_VERSION as PROTOCOL_VERSION } from './ipc-protocol.js';

export class SessionDaemonClientError extends Error {
  constructor(code, message = 'The Pi session daemon is unavailable.') {
    super(message);
    this.code = code;
  }
}

/**
 * Open a socket to the daemon and sign in on it with `hello`. `onMessage`
 * gets every frame after the sign-in. `onFail` gets a SessionDaemonClientError
 * and can be called again after the first failure.
 */
const connectToDaemon = ({ endpoint, hello, onAuthenticated, onMessage, onFail }) => {
  let authenticated = false;
  const fail = (code) => onFail(new SessionDaemonClientError(code));
  const socket = createConnection({ path: endpoint });
  socket.once('error', (error) => fail(error?.code === 'ECONNREFUSED' ? 'DAEMON_CONNECTION_REFUSED' : 'DAEMON_UNAVAILABLE'));
  // The daemon hangs up without an answer when it refuses the credential or
  // dies mid-request. Say so now rather than at the timeout.
  socket.once('close', () => fail('DAEMON_UNAVAILABLE'));
  socket.on('connect', () => {
    socket.write(`${JSON.stringify({ kind: 'authenticate', ...hello })}\n`);
  });
  readFrames(socket, {
    onTooLarge: () => fail('DAEMON_RESPONSE_TOO_LARGE'),
    onFrame: (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        fail('MALFORMED_DAEMON_RESPONSE');
        return;
      }
      if (message.protocolVersion !== PROTOCOL_VERSION) fail('UNSUPPORTED_DAEMON_PROTOCOL');
      else if (authenticated && message.kind === 'error') fail(typeof message.error?.code === 'string' ? message.error.code : 'DAEMON_REQUEST_FAILED');
      else if (authenticated) onMessage(message);
      else if (message.kind !== 'authenticated') fail('DAEMON_AUTH_FAILED');
      else {
        authenticated = true;
        onAuthenticated();
      }
    },
  });
  return socket;
};

/**
 * Send one authenticated request to the private daemon. This module is server
 * infrastructure: callers must never return its endpoint or credential.
 */
export const requestSessionDaemon = ({ endpoint, credential, command, payload, timeoutMs = 30_000 }) => new Promise((resolve, reject) => {
  const requestId = randomUUID();
  let timer;
  const finish = (settle, value) => {
    clearTimeout(timer);
    socket.destroy();
    settle(value);
  };
  const socket = connectToDaemon({
    endpoint,
    hello: { credential },
    onAuthenticated: () => {
      socket.write(`${JSON.stringify({ protocolVersion: PROTOCOL_VERSION, kind: 'request', requestId, command, payload })}\n`);
    },
    onMessage: (message) => {
      if (message.kind === 'response' && message.requestId === requestId) finish(resolve, message.result);
    },
    onFail: (error) => finish(reject, error),
  });
  timer = setTimeout(() => finish(reject, new SessionDaemonClientError('DAEMON_UNAVAILABLE')), timeoutMs);
});

/**
 * Open an authenticated server-only event subscription. The caller owns the
 * returned close function and must relay only projected frames to browsers.
 */
export const subscribeSessionDaemon = ({ endpoint, credential, sessionId, fromSequence, streamEpoch, onEvent, onError, signal, timeoutMs = 30_000 }) => {
  let closed = false;
  let timer;
  const close = () => {
    closed = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', close);
    socket.destroy();
  };
  const fail = (error) => {
    if (closed) return;
    close();
    onError?.(error);
  };
  const socket = connectToDaemon({
    endpoint,
    hello: {
      credential,
      ...(sessionId ? { sessionId } : {}),
      ...(Number.isSafeInteger(fromSequence) && fromSequence >= 0 ? { fromSequence } : {}),
      ...(streamEpoch ? { streamEpoch } : {}),
    },
    onAuthenticated: () => clearTimeout(timer),
    onMessage: (message) => {
      if (message.kind === 'event') onEvent?.(message);
    },
    onFail: fail,
  });
  timer = setTimeout(() => fail(new SessionDaemonClientError('DAEMON_UNAVAILABLE')), timeoutMs);
  if (signal?.aborted) close();
  else signal?.addEventListener('abort', close, { once: true });
  return close;
};
