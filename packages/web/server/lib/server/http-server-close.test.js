import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createHttpServerCloser } from './http-server-close.js';

const cleanups = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

const startServer = async (handler) => {
  const server = http.createServer(handler);
  const close = createHttpServerCloser(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => server.closeAllConnections());
  return { server, close, port: server.address().port };
};

describe('createHttpServerCloser', () => {
  it('does not wait for a connection that never sent a request', async () => {
    const { server, close, port } = await startServer((_req, res) => res.end('ok'));
    const accepted = new Promise((resolve) => server.once('connection', resolve));
    const client = net.connect(port, '127.0.0.1');
    client.on('error', () => {});
    cleanups.push(() => client.destroy());
    await accepted;

    await close();
  }, 2_000);

  it('lets a request in progress finish, then drops its connection', async () => {
    let finish;
    const received = new Promise((resolve) => { finish = resolve; });
    const { close, port } = await startServer((_req, res) => finish(res));
    const body = fetch(`http://127.0.0.1:${port}/`).then((response) => response.text());
    const res = await received;

    let closed = false;
    const closing = close().then(() => { closed = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closed).toBe(false);

    res.end('saved');
    expect(await body).toBe('saved');
    // The client would keep the connection for seconds if the server let it.
    await closing;
  }, 1_500);

  it('lets a request that is still arriving finish', async () => {
    const { server, close, port } = await startServer((_req, res) => res.end('late'));
    const arrived = new Promise((resolve) => server.once('connection', resolve));
    const client = net.connect(port, '127.0.0.1');
    cleanups.push(() => client.destroy());
    let answer = '';
    client.on('data', (chunk) => { answer += chunk; });
    client.write('GET / HTTP/1.1\r\nHost: x\r\n');
    const socket = await arrived;
    while (!socket.bytesRead) await new Promise((resolve) => setTimeout(resolve, 5));

    const closing = close();
    client.write('\r\n');
    await closing;
    await new Promise((resolve) => client.once('close', resolve));
    expect(answer).toContain('late');
  }, 2_000);

  it('does not cut off a response that is still being sent when another finishes', async () => {
    const big = Buffer.alloc(32 * 1024 * 1024, 'x');
    const pending = {};
    const { close, port } = await startServer((req, res) => {
      pending[req.url] = res;
      if (pending['/big'] && pending['/small']) pending.ready();
    });
    const ready = new Promise((resolve) => { pending.ready = resolve; });
    const slow = await new Promise((resolve) => {
      const request = http.get({ port, host: '127.0.0.1', path: '/big' });
      request.on('response', resolve);
      const small = http.get({ port, host: '127.0.0.1', path: '/small' }, (res) => res.resume());
      small.on('error', () => {});
      void ready.then(() => {
        void close();
        // All written, but the client is not reading yet.
        pending['/big'].end(big);
        pending['/small'].end('ok');
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    let received = 0;
    for await (const chunk of slow) received += chunk.length;
    expect(received).toBe(big.length);
  }, 5_000);

  it('answers the request that starts the stop', async () => {
    let close;
    const started = await startServer((_req, res) => {
      res.end('stopping');
      void close();
    });
    close = started.close;
    const response = await fetch(`http://127.0.0.1:${started.port}/`);
    expect(await response.text()).toBe('stopping');
  }, 2_000);
});
