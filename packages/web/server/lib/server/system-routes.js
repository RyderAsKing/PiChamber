import net from 'node:net';

import { requestOrigin } from '../security/request-address.js';

const COMPATIBILITY = {
  apiVersion: 1,
  minClientApiVersion: 1,
  capabilities: [
    'api.health.v1',
    'api.runtime-url.v1',
    'api.raw-file.v1',
    'realtime.sse.v1',
    'realtime.websocket.global-events.v1',
    'terminal.websocket.v1',
  ],
};

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'];

const allocateLoopbackPort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.on('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

/**
 * What anyone may ask the server, plus shutdown, which `requireApiAuth`
 * guards. Before the `/api` gate and the body parsers.
 *
 * `origin` describes the server, reported as is so clients can adapt without
 * probing: `{ pichamberVersion, runtime, deploymentKind, serverPlatform,
 * serverDistribution }`. `deploymentKind` is 'docker' for the container image
 * and 'host' otherwise; `serverDistribution` is the Linux distribution id or
 * undefined.
 */
export const registerServerStatusRoutes = (app, { origin, apiOnly, offlineMode = false, serverStartedAt, getServerPort, getServerId, gracefulShutdown, requireApiAuth }) => {
  // The server's identity is a hash of its public signing key, not a secret. A
  // client checks with it that an address it learned belongs to the server it
  // knows, before it sends its bearer token there. A failure to read it never
  // breaks health reporting.
  const identity = async () => ({
    ...origin,
    compatibility: COMPATIBILITY,
    serverId: await getServerId().catch(() => undefined),
  });

  app.get('/health', async (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString(), ...await identity(), pi: { state: 'ready' }, apiOnly });
  });

  app.get('/api/version', async (_req, res) => {
    res.json({ status: 'ok', ...await identity(), startedAt: serverStartedAt });
  });

  app.get('/api/system/info', (_req, res) => {
    res.json({ ...origin, offlineMode: Boolean(offlineMode), pid: process.pid, startedAt: serverStartedAt, port: getServerPort(), tunnelUrl: null });
  });

  // A hint only: another process can take the port before the caller binds it.
  app.get('/api/system/free-port', async (_req, res) => {
    try {
      res.json({ port: await allocateLoopbackPort() });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/system/shutdown', requireApiAuth, (_req, res) => {
    res.json({ ok: true });
    gracefulShutdown({ exitProcess: true }).catch((error) => {
      console.error('Shutdown request failed:', error?.message || error);
    });
  });
};

/** What only a signed-in client may ask. After the `/api` gate. */
export const registerSystemRoutes = (app, { publicUrl, getDiagnostics }) => {
  // The addresses Settings → About lists: the configured public URL, which is
  // the operator's to share, and the address this request reached the server
  // at, so a reverse proxy or a Docker port mapping shows the address the
  // client used and not the container's own port.
  app.get('/api/system/addresses', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ publicUrl, requestUrl: requestOrigin(req) });
  });

  // Overlapping requests share one batch of host probes.
  let inflight = null;
  app.get('/api/system/diagnostics', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    inflight ??= getDiagnostics().finally(() => { inflight = null; });
    try {
      res.json(await inflight);
    } catch {
      res.status(500).json({ error: 'Failed to collect diagnostics' });
    }
  });

  app.post('/api/system/probe-url', async (req, res) => {
    const url = typeof req.body?.url === 'string' ? URL.parse(req.body.url) : null;
    if (!url || !['http:', 'https:'].includes(url.protocol) || !LOOPBACK_HOSTS.includes(url.hostname)) {
      return res.status(400).json({ ok: false, error: 'Invalid loopback URL' });
    }
    try {
      const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(1500) });
      await response.body?.cancel();
      res.json({ ok: true, status: response.status });
    } catch (error) {
      res.json({ ok: false, error: error?.message || 'Probe failed' });
    }
  });
};
