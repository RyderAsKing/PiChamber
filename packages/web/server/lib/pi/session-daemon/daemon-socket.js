// The daemon's private socket: who may connect, and requests answered one at
// a time per connection.
import { chmod, lstat, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname } from 'node:path';

import { writeFrame, writeLine } from './event-stream.js';
import {
  readFrames,
  SESSION_DAEMON_MAX_FRAME_BYTES,
  SESSION_DAEMON_PROTOCOL_VERSION,
  SessionDaemonProtocolError,
} from './ipc-protocol.js';

/**
 * `onClient(socket, hello)` gets each authenticated client, and
 * `answer({ command, payload })` runs its requests. A request that fails ends
 * its connection with the error's code.
 */
export const createDaemonSocket = ({ endpoint, credential, platform, onClient, answer }) => {
  // A Windows named pipe has no file.
  const isFile = platform !== 'win32';
  let server;

  const answerRequest = async (socket, { protocolVersion, kind, requestId, command, payload }) => {
    if (protocolVersion !== SESSION_DAEMON_PROTOCOL_VERSION || kind !== 'request' || typeof requestId !== 'string') {
      throw new SessionDaemonProtocolError('INVALID_REQUEST', 'The daemon request is invalid.');
    }
    const result = await answer({ command, payload: payload ?? {} }) ?? {};
    const line = `${JSON.stringify({ protocolVersion, kind: 'response', requestId, result })}\n`;
    if (Buffer.byteLength(line) > SESSION_DAEMON_MAX_FRAME_BYTES) {
      throw new SessionDaemonProtocolError('DAEMON_RESPONSE_TOO_LARGE', 'The daemon response exceeds the IPC frame limit.');
    }
    writeLine(socket, line);
  };

  const onConnection = (socket) => {
    let authenticated = false;
    let requests = Promise.resolve();
    const reject = (error) => {
      if (authenticated) writeFrame(socket, { kind: 'error', error: { code: error.code ?? 'INVALID_REQUEST' } });
      socket.destroy();
    };
    const onMessage = (message) => {
      if (authenticated) {
        requests = requests.then(() => answerRequest(socket, message)).catch(reject);
        return;
      }
      if (message.kind !== 'authenticate' || message.credential !== credential) {
        throw new SessionDaemonProtocolError('UNAUTHORIZED', 'The daemon client is not authorized.');
      }
      authenticated = true;
      onClient(socket, message);
    };
    socket.on('error', () => {});
    readFrames(socket, {
      onTooLarge: () => reject(new SessionDaemonProtocolError('FRAME_TOO_LARGE', 'The daemon frame is too large.')),
      onFrame: (line) => {
        try {
          onMessage(JSON.parse(line));
        } catch (error) {
          reject(error);
        }
      },
    });
  };

  return {
    async listen() {
      if (isFile) {
        await mkdir(dirname(endpoint), { recursive: true, mode: 0o700 });
        await chmod(dirname(endpoint), 0o700);
        const isTaken = await lstat(endpoint).then(() => true, (error) => {
          if (error.code !== 'ENOENT') throw error;
          return false;
        });
        if (isTaken) throw new SessionDaemonProtocolError('ENDPOINT_IN_USE', 'The daemon endpoint already exists.');
      }
      server = createServer(onConnection);
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ path: endpoint }, () => {
          server.off('error', reject);
          resolve();
        });
      });
      if (isFile) await chmod(endpoint, 0o600);
    },
    /** Take no more connections. Resolves once the open ones have ended. */
    close: () => new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    }),
    /** Remove the socket file, once nothing of the daemon is left. */
    async remove() {
      if (isFile) await rm(endpoint, { force: true });
    },
  };
};
