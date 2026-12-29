import { afterEach, describe, expect, it } from 'vitest';
import { createConnection, createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDaemonSocket } from './daemon-socket.js';
import { writeFrame, writeLine } from './event-stream.js';
import { requestSessionDaemon, subscribeSessionDaemon } from './ipc-client.js';
import { SESSION_DAEMON_MAX_FRAME_BYTES, SessionDaemonProtocolError } from './ipc-protocol.js';

const credential = 'test-private-credential';
const roots = [];
const servers = [];

const endpointFor = (root) => process.platform === 'win32'
  ? `\\\\.\\pipe\\pichamber-ipc-test-${createHash('sha1').update(root).digest('hex').slice(0, 16)}`
  : join(root, 'daemon.sock');

const startServer = async (respond) => {
  const root = await mkdtemp(join(tmpdir(), 'pichamber-ipc-client-'));
  roots.push(root);
  const endpoint = endpointFor(root);
  const server = createServer((socket) => {
    socket.on('error', () => {});
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      while (buffer.includes('\n')) {
        const newline = buffer.indexOf('\n');
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        const frame = JSON.parse(line);
        if (frame.kind === 'authenticate') {
          socket.write(`${JSON.stringify({ protocolVersion: 1, kind: 'authenticated' })}\n`);
        } else if (frame.kind === 'request') {
          respond(socket, frame);
        }
      }
    });
  });
  servers.push(server);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ path: endpoint }, resolve);
  });
  return endpoint;
};

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('session daemon IPC client framing', () => {
  it('distinguishes malformed JSON from an oversized response frame', async () => {
    const malformedEndpoint = await startServer((socket) => socket.end('{not-json}\n'));
    await expect(requestSessionDaemon({
      endpoint: malformedEndpoint,
      credential,
      command: 'runtime.health',
    })).rejects.toMatchObject({ code: 'MALFORMED_DAEMON_RESPONSE' });

    const oversizedEndpoint = await startServer((socket) => {
      socket.end(`${'A'.repeat(SESSION_DAEMON_MAX_FRAME_BYTES + 1)}\n`);
    });
    await expect(requestSessionDaemon({
      endpoint: oversizedEndpoint,
      credential,
      command: 'runtime.health',
    })).rejects.toMatchObject({ code: 'DAEMON_RESPONSE_TOO_LARGE' });
  }, 20_000);

  it('fails at once when the daemon hangs up without answering', async () => {
    const endpoint = await startServer((socket) => socket.end());
    await expect(requestSessionDaemon({ endpoint, credential, command: 'runtime.health' }))
      .rejects.toMatchObject({ code: 'DAEMON_UNAVAILABLE' });
  });

  it('parses complete frames before bounding the incomplete remainder', async () => {
    const endpoint = await startServer((socket, request) => {
      const response = JSON.stringify({
        protocolVersion: 1,
        kind: 'response',
        requestId: request.requestId,
        result: { ok: true },
      });
      socket.end(`${response}\n${'A'.repeat(SESSION_DAEMON_MAX_FRAME_BYTES)}`);
    });

    await expect(requestSessionDaemon({ endpoint, credential, command: 'runtime.health' }))
      .resolves.toEqual({ ok: true });
  });

  it('stamps the subscribe authenticate frame with the cursor streamEpoch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pichamber-ipc-client-'));
    roots.push(root);
    const endpoint = endpointFor(root);
    let seenAuthenticate;
    const peers = new Set();
    const server = createServer((socket) => {
      peers.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => peers.delete(socket));
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        while (buffer.includes('\n')) {
          const newline = buffer.indexOf('\n');
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          const frame = JSON.parse(line);
          if (frame.kind === 'authenticate') {
            seenAuthenticate = frame;
            socket.write(`${JSON.stringify({ protocolVersion: 1, kind: 'authenticated' })}\n`);
            socket.write(`${JSON.stringify({
              protocolVersion: 1,
              kind: 'event',
              event: 'session.snapshot',
              sequence: 0,
              streamEpoch: 'epoch-abc123',
            })}\n`);
          }
        }
      });
    });
    servers.push(server);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ path: endpoint }, resolve);
    });

    const events = [];
    let closeCalled = false;
    const close = subscribeSessionDaemon({
      endpoint,
      credential,
      sessionId: 'pi-session-1',
      fromSequence: 7,
      streamEpoch: 'epoch-abc123',
      onEvent: (event) => events.push(event),
      onError: () => {},
    });
    try {
      for (let attempt = 0; attempt < 50 && events.length === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(seenAuthenticate).toMatchObject({
        credential,
        sessionId: 'pi-session-1',
        fromSequence: 7,
        streamEpoch: 'epoch-abc123',
      });
      expect(events[0]).toMatchObject({ kind: 'event', streamEpoch: 'epoch-abc123' });
      close();
      closeCalled = true;
      for (let attempt = 0; attempt < 50 && peers.size > 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(peers.size).toBe(0);
    } finally {
      if (!closeCalled) close();
      for (const peer of peers) peer.destroy();
    }
  }, 20_000);

  it('aborts an opening subscription without reporting a transport error', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pichamber-ipc-client-'));
    roots.push(root);
    const endpoint = endpointFor(root);
    const peers = new Set();
    const server = createServer((socket) => {
      peers.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => peers.delete(socket));
      socket.resume();
      // Deliberately never authenticate. The AbortSignal must close this
      // opening socket instead of waiting for the 30-second setup timeout.
    });
    servers.push(server);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ path: endpoint }, resolve);
    });

    const controller = new AbortController();
    const errors = [];
    subscribeSessionDaemon({
      endpoint,
      credential,
      signal: controller.signal,
      onError: (error) => errors.push(error),
    });
    for (let attempt = 0; attempt < 50 && peers.size === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(peers.size).toBe(1);
    controller.abort();
    for (let attempt = 0; attempt < 50 && peers.size > 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(peers.size).toBe(0);
    expect(errors).toEqual([]);
  });
});

describe('daemon socket error delivery and teardown', () => {
  const startDaemonSocket = async ({ answer, onClient, rejectCloseTimeoutMs } = {}) => {
    const root = await mkdtemp(join(tmpdir(), 'pichamber-daemon-socket-'));
    roots.push(root);
    const endpoint = endpointFor(root);
    const daemonSocket = createDaemonSocket({
      endpoint,
      credential,
      platform: process.platform,
      rejectCloseTimeoutMs,
      onClient: onClient ?? ((socket) => writeFrame(socket, { kind: 'authenticated' })),
      answer: answer ?? (async () => ({ ok: true })),
    });
    await daemonSocket.listen();
    servers.push({ close: (done) => daemonSocket.close().catch(() => {}).then(() => daemonSocket.remove()).finally(done) });
    return { endpoint, daemonSocket };
  };

  const sendRaw = (endpoint, frames) => new Promise((resolve, reject) => {
    const chunks = [];
    const client = createConnection({ path: endpoint });
    client.on('error', reject);
    client.on('data', (chunk) => chunks.push(chunk.toString('utf8')));
    client.on('close', () => resolve(chunks.join('')));
    client.on('connect', () => client.write(`${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`));
  });

  const openStalled = (endpoint, isReady) => {
    const client = createConnection({ path: endpoint });
    client.on('error', () => {});
    const ready = new Promise((resolve, reject) => {
      let poll;
      const finish = (settle, value) => {
        clearInterval(poll);
        clearTimeout(timeout);
        settle(value);
      };
      const timeout = setTimeout(() => finish(reject, new Error('timed out waiting for peer state')), 2_000);
      timeout.unref();
      client.on('connect', () => {
        client.pause();
        client.write([
          JSON.stringify({ kind: 'authenticate', credential }),
          JSON.stringify({ protocolVersion: 1, kind: 'request', requestId: '1', command: 'runtime.claim' }),
        ].join('\n') + '\n');
        poll = setInterval(() => {
          if (isReady()) finish(resolve);
        }, 10);
        poll.unref();
      });
    });
    return { client, ready };
  };

  it('delivers authenticated error codes before closing, even across repeated rejections', async () => {
    const { endpoint } = await startDaemonSocket({
      answer: async ({ command }) => {
        if (command === 'NO_CODE') throw undefined;
        throw new SessionDaemonProtocolError(command, `Rejected ${command}`);
      },
    });
    for (const code of ['OWNERSHIP_CONFLICT', 'OWNERSHIP_MISMATCH', 'SESSION_IN_USE']) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await expect(requestSessionDaemon({ endpoint, credential, command: code })).rejects.toMatchObject({ code });
      }
    }
    await expect(requestSessionDaemon({ endpoint, credential, command: 'NO_CODE' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('drops pipelined frames after a rejected frame and ignores writes after end', async () => {
    const answered = [];
    let acceptedSocket = null;
    const { endpoint } = await startDaemonSocket({
      onClient: (socket) => {
        acceptedSocket = socket;
        writeFrame(socket, { kind: 'authenticated' });
      },
      answer: async ({ command }) => {
        answered.push(command);
        if (command === 'fail') throw new SessionDaemonProtocolError('OWNERSHIP_CONFLICT', 'busy');
        return { ok: true };
      },
    });

    const received = await sendRaw(endpoint, [
      { kind: 'authenticate', credential },
      { protocolVersion: 1, kind: 'request', requestId: '1', command: 'fail' },
      { protocolVersion: 1, kind: 'request', requestId: '2', command: 'must-not-run' },
    ]);

    expect(answered).toEqual(['fail']);
    expect(received).toContain('"code":"OWNERSHIP_CONFLICT"');
    expect(() => writeLine(acceptedSocket, '{"kind":"event"}\n')).not.toThrow();
    expect(() => writeLine(
      { destroyed: false, writableEnded: true, write: () => { throw new Error('ERR_STREAM_WRITE_AFTER_END'); } },
      '{"kind":"event"}\n',
    )).not.toThrow();
  });

  it('destroys unauthenticated connections immediately and bounds stalled half-closed peers', async () => {
    let acceptedSocket = null;
    const { endpoint } = await startDaemonSocket({
      rejectCloseTimeoutMs: 50,
      onClient: (socket) => {
        acceptedSocket = socket;
        writeFrame(socket, { kind: 'authenticated' });
      },
      answer: async () => { throw new SessionDaemonProtocolError('OWNERSHIP_CONFLICT', 'busy'); },
    });

    expect(await sendRaw(endpoint, [{ kind: 'authenticate', credential: 'wrong' }])).toBe('');

    const startedAt = Date.now();
    const stalled = openStalled(endpoint, () => acceptedSocket?.destroyed);
    try {
      await stalled.ready;
      expect(Date.now() - startedAt).toBeLessThan(1_500);
    } finally {
      stalled.client.destroy();
    }

    let closingSocket = null;
    const { endpoint: shutdownEndpoint, daemonSocket: shutdownSocket } = await startDaemonSocket({
      rejectCloseTimeoutMs: 10_000,
      onClient: (socket) => {
        closingSocket = socket;
        writeFrame(socket, { kind: 'authenticated' });
      },
      answer: async () => { throw new SessionDaemonProtocolError('OWNERSHIP_CONFLICT', 'busy'); },
    });
    const hanging = openStalled(shutdownEndpoint, () => closingSocket?.writableEnded);
    try {
      await hanging.ready;
      expect(() => writeLine(closingSocket, '{"kind":"event"}\n')).not.toThrow();
      const closeStartedAt = Date.now();
      await shutdownSocket.close();
      expect(Date.now() - closeStartedAt).toBeLessThan(1_000);
      expect(closingSocket.destroyed).toBe(true);
    } finally {
      hanging.client.destroy();
    }

    let releaseInFlight;
    let lateSocket = null;
    const { endpoint: lateEndpoint, daemonSocket: lateDaemonSocket } = await startDaemonSocket({
      rejectCloseTimeoutMs: 10_000,
      onClient: (socket) => {
        lateSocket = socket;
        writeFrame(socket, { kind: 'authenticated' });
      },
      answer: () => new Promise((_, rejectAnswer) => {
        releaseInFlight = () => rejectAnswer(new SessionDaemonProtocolError('OWNERSHIP_CONFLICT', 'busy'));
      }),
    });
    const inFlight = openStalled(lateEndpoint, () => Boolean(releaseInFlight));
    try {
      await inFlight.ready;
      const lateCloseStartedAt = Date.now();
      const closing = lateDaemonSocket.close();
      releaseInFlight();
      await closing;
      expect(Date.now() - lateCloseStartedAt).toBeLessThan(1_000);
      expect(lateSocket.destroyed).toBe(true);
    } finally {
      inFlight.client.destroy();
    }
  });
});
