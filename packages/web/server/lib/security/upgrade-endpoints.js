const endpointsByServer = new WeakMap();

const requestPathname = (url) => (URL.canParse(url ?? '', 'http://localhost') ? new URL(url, 'http://localhost').pathname : '');

/**
 * Gives WebSocket requests on `server` whose path `matches` to `handle(req,
 * socket, head)`, until the returned function is called. One that no endpoint
 * takes is refused, since Node leaves its socket open without an answer.
 */
export const onWebSocketUpgrade = ({ server, security, matches, handle }) => {
  let endpoints = endpointsByServer.get(server);
  if (!endpoints) {
    endpoints = new Set();
    endpointsByServer.set(server, endpoints);
    server.on('upgrade', (req, socket, head) => {
      // Node removes its own error handler from an upgraded socket, so a client
      // that resets the connection before it is open would crash the process.
      socket.on('error', () => socket.destroy());
      const pathname = requestPathname(req.url);
      const endpoint = [...endpoints].find((entry) => entry.matches(pathname));
      if (endpoint) endpoint.handle(req, socket, head);
      else security.rejectWebSocketUpgrade(socket, 404, 'Not found');
    });
  }
  const endpoint = { matches, handle };
  endpoints.add(endpoint);
  return () => { endpoints.delete(endpoint); };
};
