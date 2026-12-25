import express from 'express';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { afterTest } from '../http.test-kit.js';
import { createPiEventStreamRegistry, openPiEventStream } from './event-stream.js';
import { fakeDaemon, serve, startRoutes } from './routes.test-kit.js';

const HEARTBEAT = 'event: heartbeat\ndata: {}\n\n';
const settle = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

/** A response whose client never reads: written bytes stay buffered, and it drains only when told to. */
const stalledResponse = (highWaterMark = Infinity) => {
  const res = Object.assign(new EventEmitter(), { chunks: [], ends: 0, destroyed: false, writableEnded: false, writableLength: 0 });
  return Object.assign(res, {
    write: (chunk) => {
      res.chunks.push(chunk);
      res.writableLength += Buffer.byteLength(chunk);
      return res.writableLength < highWaterMark;
    },
    end: () => { res.ends += 1; res.writableEnded = true; },
    destroy: () => {
      if (res.destroyed) return;
      res.destroyed = true;
      res.emit('close');
    },
  });
};

describe('one client\'s stream', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  /** Opens a stream over a daemon subscription; `pending` leaves that subscription still opening. */
  const open = async ({ highWaterMark, pending = false, ...options } = {}) => {
    const [req, res, closeDaemon] = [new EventEmitter(), stalledResponse(highWaterMark), vi.fn()];
    let daemon;
    let subscribed;
    openPiEventStream({
      req,
      res,
      terminateTimeoutMs: 100,
      projectFrame: (frame) => frame,
      subscribe: (handlers) => {
        daemon = handlers;
        return new Promise((resolve) => { subscribed = () => resolve(closeDaemon); if (!pending) subscribed(); });
      },
      ...options,
    });
    await settle();
    return {
      res,
      closeDaemon,
      signal: daemon.signal,
      subscribed: async () => { subscribed(); await settle(); },
      send: (sequence, padding = '') => daemon.onEvent({ sequence, padding }),
      fail: () => daemon.onError(),
      leave: () => req.emit('close'),
      heartbeats: () => res.chunks.filter((chunk) => chunk === HEARTBEAT).length,
      received: () => res.chunks.filter((chunk) => chunk.startsWith('data: ')).map((chunk) => JSON.parse(chunk.slice(6)).sequence),
    };
  };

  it('starts with a heartbeat, then passes events on in order', async () => {
    const stream = await open({ heartbeatMs: 10 });
    expect(stream.res.chunks).toEqual([HEARTBEAT]);
    for (const sequence of range(1, 2000)) stream.send(sequence, 'x'.repeat(50));
    expect(stream.received()).toEqual(range(1, 2000));
    vi.advanceTimersByTime(30);
    expect(stream.heartbeats()).toBe(4);
    expect([stream.res.writableEnded, stream.signal.aborted]).toEqual([false, false]);
  });

  it.each([
    ['the client leaves', (stream) => stream.leave(), 0],
    ['the socket dies', (stream) => stream.res.destroy(), 0],
    ['the daemon fails', (stream) => stream.fail(), 1],
    ['the server shuts down', (_stream, registry) => { registry.closeAll(); registry.closeAll(); }, 1],
  ])('lets go of everything once when %s', async (_why, stop, ends) => {
    for (const pending of [false, true]) {
      const registry = createPiEventStreamRegistry();
      const stream = await open({ registry, pending, heartbeatMs: 10 });
      expect(registry.size).toBe(1);
      stop(stream, registry);
      stream.leave();
      // A subscription that opens too late is closed as well.
      await stream.subscribed();
      stream.send(1);
      vi.advanceTimersByTime(60_000);
      expect([stream.closeDaemon.mock.calls.length, stream.signal.aborted, registry.size, stream.res.ends]).toEqual([1, true, 0, ends]);
      expect(stream.res.chunks).toEqual(pending ? [] : [HEARTBEAT]);
      // An error with no listener would take the server down.
      if (!stream.res.destroyed) expect(() => stream.res.emit('error', new Error('late'))).not.toThrow();
    }
  });

  it('disconnects a client that falls too far behind, without a gap in what it got', async () => {
    const [slow, healthy] = [await open({ maxBufferedBytes: 1024 }), await open()];
    for (const stream of [slow, healthy]) for (const sequence of range(1, 200)) stream.send(sequence);
    const got = slow.received();
    expect(got).toEqual(range(1, got.length));
    expect(got.length).toBeGreaterThan(0);
    expect(slow.res.writableLength).toBeLessThanOrEqual(1024);
    expect([slow.res.ends, slow.closeDaemon.mock.calls.length]).toEqual([1, 1]);
    expect(healthy.received()).toEqual(range(1, 200));
    // One event larger than the limit is not written at all.
    const huge = await open({ maxBufferedBytes: 100 });
    huge.send(1, 'x'.repeat(380));
    expect([huge.res.chunks, huge.res.writableEnded]).toEqual([[HEARTBEAT], true]);
    // Ending waits behind the unread data, so the socket itself is dropped after a while.
    vi.advanceTimersByTime(99);
    expect(slow.res.destroyed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(slow.res.destroyed).toBe(true);
  });

  it('gives a full socket a limited time to drain', async () => {
    const [stuck, drained] = [await open({ highWaterMark: 40, drainTimeoutMs: 100 }), await open({ highWaterMark: 40, drainTimeoutMs: 100 })];
    for (const stream of [stuck, drained]) stream.send(1);
    vi.advanceTimersByTime(99);
    expect(stuck.res.writableEnded).toBe(false);
    drained.res.emit('drain');
    vi.advanceTimersByTime(1);
    expect([stuck.res.ends, stuck.closeDaemon.mock.calls.length, drained.res.ends]).toEqual([1, 1, 0]);
    vi.advanceTimersByTime(100);
    expect([stuck.res.destroyed, drained.res.destroyed]).toEqual([true, false]);
    for (const stream of [stuck, drained]) stream.send(2);
    expect([stuck.received(), drained.received()]).toEqual([[1], [1, 2]]);
  });
});

describe('over a real connection', () => {
  it('closes the daemon subscription of a client that left while it was opening', async () => {
    let subscribed;
    const closeDaemon = vi.fn();
    const daemon = { ...fakeDaemon(), subscribe: () => new Promise((resolve) => { subscribed = () => resolve(closeDaemon); }) };
    const { origin } = await startRoutes(daemon);
    const controller = new AbortController();
    const left = fetch(`${origin}/api/pi/events`, { signal: controller.signal }).then((response) => response.text()).catch(() => 'left');
    await vi.waitFor(() => expect(subscribed).toBeDefined());
    controller.abort();
    expect(await left).toBe('left');
    subscribed();
    await vi.waitFor(() => expect(closeDaemon).toHaveBeenCalledOnce());
  });

  it('answers with an error, not a stream, when there is no daemon', async () => {
    const { origin } = await startRoutes(undefined);
    const response = await fetch(`${origin}/api/pi/events`);
    expect([response.status, await response.json()]).toEqual([503, { error: { code: 'DAEMON_UNAVAILABLE' } }]);
  });

  it.each([
    ['too far behind', 64 * 1024, false],
    ['shut down', undefined, true],
  ])('frees the socket of a client that never reads once it is %s', async (_why, maxBufferedBytes, shutDown) => {
    const registry = createPiEventStreamRegistry();
    let res;
    const app = express();
    app.get('/events', (req, response) => {
      res = response;
      openPiEventStream({
        req, res, registry, maxBufferedBytes, drainTimeoutMs: 60_000, terminateTimeoutMs: 100,
        projectFrame: (frame) => frame,
        subscribe: async ({ onEvent }) => {
          // Close to the default limit, and more than the system buffers for the client.
          for (const sequence of range(1, 3500)) onEvent({ sequence, padding: 'y'.repeat(2000) });
          return () => {};
        },
      });
    });
    const client = net.connect(new URL(await serve(app)).port, '127.0.0.1', () => { client.write('GET /events HTTP/1.1\r\nHost: localhost\r\n\r\n'); client.pause(); });
    client.on('error', () => {});
    afterTest(() => client.destroy());
    await vi.waitFor(() => expect(res).toBeDefined());
    if (shutDown) {
      await vi.waitFor(() => expect(res.writableLength).toBeGreaterThan(0));
      expect(res.writableEnded).toBe(false);
      registry.closeAll();
    }
    await vi.waitFor(() => expect([res.destroyed, registry.size]).toEqual([true, 0]));
  });
});
