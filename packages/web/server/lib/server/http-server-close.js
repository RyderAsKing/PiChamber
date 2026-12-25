/**
 * Close an HTTP server, waiting only for requests in progress.
 *
 * `server.close()` alone also waits for two kinds of connection that carry no
 * work:
 * - One that never sent a request. Browsers open spares ahead of time, and one
 *   open tab could hold a stop for about a minute.
 * - One whose last request finished after the stop began. It stays open for
 *   more requests, so a tab that keeps asking keeps it.
 */
export const createHttpServerCloser = (server) => {
  const unused = new Set();
  let closing = false;
  server.on('connection', (socket) => {
    unused.add(socket);
    socket.once('close', () => unused.delete(socket));
  });
  server.on('upgrade', (req) => unused.delete(req.socket));
  server.on('request', (req, res) => {
    unused.delete(req.socket);
    res.once('close', () => { if (closing) server.closeIdleConnections(); });
  });

  return () => new Promise((resolve, reject) => {
    closing = true;
    server.close((error) => error ? reject(error) : resolve());
    for (const socket of unused) socket.destroy();
  });
};
