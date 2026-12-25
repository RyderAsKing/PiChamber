/**
 * Close an HTTP server, waiting only for requests in progress.
 *
 * `server.close()` alone also waits for two kinds of connection that carry no
 * work:
 * - One that never sent anything. Browsers open spares ahead of time, and one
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
  // Before the app's own listeners: a handler may start the stop itself.
  server.prependListener('upgrade', (req) => unused.delete(req.socket));
  server.prependListener('request', (req, res) => {
    const { socket } = req;
    unused.delete(socket);
    // Only this connection, once its output is flushed. A server-wide idle
    // sweep would cut off other responses that are still being written.
    res.once('close', () => { if (closing) socket.end(() => socket.destroy()); });
  });

  return () => new Promise((resolve, reject) => {
    closing = true;
    server.close((error) => error ? reject(error) : resolve());
    for (const socket of unused) {
      // Some bytes in: a request is still arriving, so let it finish.
      if (!socket.bytesRead) socket.destroy();
    }
  });
};
