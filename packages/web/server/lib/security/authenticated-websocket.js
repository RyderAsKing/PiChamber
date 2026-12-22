import { WebSocketServer } from 'ws';

const HEARTBEAT_MS = 30_000;
const CLOSE_GRACE_MS = 1000;

export const requestPathname = (url) => (URL.canParse(url ?? '', 'http://localhost') ? new URL(url, 'http://localhost').pathname : '');

/**
 * One of PiChamber's own WebSocket endpoints, at `path` on `server`. A socket
 * opens only for a signed-in request from an allowed origin; without UI auth,
 * another site's page still cannot open it. It then stays registered under
 * the signed-in principal, so signing that device out closes it, however long
 * ago the 60-second URL token that opened it ran out. Pings keep idle sockets
 * open. `onConnection(socket, req)` runs for each one that opens.
 */
export const serveAuthenticatedWebSocket = ({ server, path, maxPayload, security, uiAuthController, liveRevocation, onConnection }) => {
  const sockets = new WebSocketServer({ noServer: true, maxPayload });
  let closed = false;

  sockets.on('connection', (socket, req) => {
    const heartbeat = setInterval(() => socket.ping(), HEARTBEAT_MS);
    heartbeat.unref();
    socket.on('close', () => clearInterval(heartbeat));
    socket.on('error', () => {});
    onConnection(socket, req);
  });

  const open = async (req, socket, head) => {
    const refuse = (status, reason) => security.rejectWebSocketUpgrade(socket, status, reason);
    // Read before the first await, so a sign-out that races the checks below
    // is noticed when the connection is registered.
    const generation = liveRevocation?.getGeneration();
    const uiAuthEnabled = Boolean(uiAuthController?.enabled);
    const principal = uiAuthEnabled ? await uiAuthController.ensureSessionToken(req, null) : null;
    if (uiAuthEnabled && !principal) return refuse(401, 'UI authentication required');
    if (!security.isUpgradeOriginAllowed(req, uiAuthEnabled)) return refuse(403, 'Invalid origin');
    if (closed) return refuse(503, 'Shutting down');
    if (principal && liveRevocation) {
      const tracked = liveRevocation.trackLiveConnection({ principal, generation, close: () => socket.destroy() });
      // Revoked meanwhile, or too many connections: already destroyed.
      if (!tracked.active) return;
      socket.once('close', () => tracked.end());
    }
    sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit('connection', ws, req));
  };

  const onUpgrade = (req, socket, head) => {
    if (requestPathname(req.url) !== path) return;
    // Node removes its own error handler from an upgraded socket, so a client
    // that resets the connection during the checks would crash the process.
    socket.on('error', () => socket.destroy());
    open(req, socket, head).catch(() => security.rejectWebSocketUpgrade(socket, 500, 'Upgrade failed'));
  };
  server.on('upgrade', onUpgrade);

  return {
    close: async () => {
      closed = true;
      server.off('upgrade', onUpgrade);
      for (const client of sockets.clients) client.terminate();
      await Promise.race([
        new Promise((resolve) => sockets.close(resolve)),
        new Promise((resolve) => setTimeout(resolve, CLOSE_GRACE_MS)),
      ]);
    },
  };
};
