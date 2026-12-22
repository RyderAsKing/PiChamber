import { spawn } from 'node:child_process';
import http from 'node:http';
import { Duplex } from 'node:stream';
import tls from 'node:tls';

const TIMEOUT_MS = 5_000;
// `/health` is a few hundred bytes. Whatever answers must not fill the memory.
const MAX_BODY_BYTES = 64 * 1024;

// No Authorization header or cookie: it is not known yet who answers.
const headers = { Accept: 'application/json' };

/**
 * Asks for `/health` through `tailscale nc`, for a machine that cannot reach
 * its own ts.net name: tailscaled in a container without a network interface,
 * or a resolver that does not use MagicDNS. TLS runs over the command's stdin
 * and stdout, and the certificate is checked as for any HTTPS request.
 * Resolves to `{ status, body }`, and rejects when nothing answers.
 */
export const createTailnetHealthFetch = (executable) => ({ host, port, timeoutMs = TIMEOUT_MS }) => new Promise((resolve, reject) => {
  const child = spawn(executable, ['nc', host, String(port)], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const tunnel = Duplex.from({ readable: child.stdout, writable: child.stdin });
  const socket = tls.connect({ socket: tunnel, servername: host });
  // Without an `agent` option: any agent would look the host up again.
  const request = http.request({ host, port, path: '/health', headers, createConnection: () => socket });

  const timer = setTimeout(() => finish(reject, new Error('Timed out.')), timeoutMs);
  const finish = (settle, value) => {
    clearTimeout(timer);
    settle(value);
    for (const stream of [request, socket, tunnel]) stream.destroy();
    child.kill('SIGKILL');
  };
  // They stay on afterwards, for what the teardown itself causes.
  for (const source of [child, tunnel, socket, request]) source.on('error', (error) => finish(reject, error));

  request.on('response', async (response) => {
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response) {
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) throw new Error('The answer is too large.');
        chunks.push(chunk);
      }
      finish(resolve, { status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    } catch (error) {
      finish(reject, error);
    }
  });
  request.end();
});

/**
 * Whether a URL leads to this server, by the server id its `/health` gives.
 * An answer from the URL itself is final. Only when nothing answers is it
 * asked again over the tailnet.
 */
export const createServerCheck = ({ fetchImpl, tailnetHealthFetch, getServerId }) => {
  const ask = async (url) => {
    let response;
    try {
      response = await fetchImpl(`${url}/health`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      const { hostname, port } = new URL(url);
      return tailnetHealthFetch({ host: hostname, port: Number(port) || 443 });
    }
    return { status: response.status, body: await response.json() };
  };
  return async (url) => {
    try {
      const serverId = await getServerId();
      const { status, body } = await ask(url);
      return status >= 200 && status < 300 && Boolean(serverId) && body.serverId === serverId;
    } catch {
      return false;
    }
  };
};
