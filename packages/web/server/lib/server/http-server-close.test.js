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
});
