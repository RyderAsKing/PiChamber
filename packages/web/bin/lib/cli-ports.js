import net from 'net';
import { fetchSystemInfoFromPort } from './cli-http.js';

function isPortAvailable(port, host) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.on('error', () => resolve(false));
    server.listen({ port, host }, () => {
      server.close(() => resolve(true));
    });
  });
}

/** The port when it is free, or 0, for any free one, after saying what uses it. */
async function resolveAvailablePort(port, notify) {
  if (await isPortAvailable(port)) return port;
  const occupant = await fetchSystemInfoFromPort(port);
  const used = !occupant ? 'in use' : `is used by ${occupant.runtime === 'desktop' ? 'PiChamber Desktop' : 'an existing PiChamber instance'}`;
  notify({ level: 'warning', code: 'PORT_REASSIGNED', message: `Port ${port} ${used}; using a free port` });
  return 0;
}

export { isPortAvailable, resolveAvailablePort };
