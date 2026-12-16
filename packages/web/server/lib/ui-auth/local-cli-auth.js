import crypto from 'crypto';

// The local CLI token lets the `pichamber` CLI that started a server talk to
// it (status, stop, update, pair, tunnel) without the UI password. The CLI
// generates one per instance, hands it to the server in the environment, and
// keeps it in the instance run file (mode 0600). It is accepted only as an
// `Authorization: Bearer` header on a direct connection from this machine:
//
// - the TCP peer is loopback, or the connection is from the server's own
//   address to itself (a server bound to one LAN address);
// - the Host header names loopback or that same address;
// - no proxy forwarding header is present. Tailscale Serve/Funnel and tunnel
//   connectors reach the server over loopback, so the socket address alone
//   does not prove the request started on this machine.
//
// The token is what protects the server: 256 random bits, readable only by
// the account that owns the run file. The locality check is defence in depth
// against a leaked token, not proof of origin. A local reverse proxy that
// rewrites Host to loopback and adds no header (nginx `proxy_pass` defaults)
// passes it.
export const CLI_TOKEN_ENV = 'PICHAMBER_CLI_TOKEN';

const CLI_TOKEN_PREFIX = 'oc_cli_';
const FORWARDING_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  'via',
  'cf-connecting-ip',
  'true-client-ip',
  'tailscale-user-login',
  'tailscale-funnel-request',
  'x-pichamber-relay-connection',
];

export const createCliToken = () => `${CLI_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;

const normalizeAddress = (value) => {
  if (typeof value !== 'string') return '';
  let address = value.trim().toLowerCase();
  const zoneIndex = address.indexOf('%');
  if (zoneIndex >= 0) address = address.slice(0, zoneIndex);
  if (address.startsWith('::ffff:') && /^\d+\.\d+\.\d+\.\d+$/.test(address.slice(7))) {
    address = address.slice(7);
  }
  return address;
};

const isLoopbackAddress = (address) => address === '::1' || /^127\.\d+\.\d+\.\d+$/.test(address);

const hostHeaderName = (value) => {
  if (typeof value !== 'string') return '';
  const host = value.trim().toLowerCase();
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end > 0 ? host.slice(1, end) : '';
  }
  const colon = host.indexOf(':');
  return colon >= 0 ? host.slice(0, colon) : host;
};

const isDirectLocalRequest = (req) => {
  const headers = req?.headers || {};
  if (FORWARDING_HEADERS.some((name) => headers[name] !== undefined)) return false;
  const socket = req?.socket || req?.connection;
  const remote = normalizeAddress(socket?.remoteAddress);
  const local = normalizeAddress(socket?.localAddress);
  if (!remote) return false;
  const sameMachine = isLoopbackAddress(remote) || (local !== '' && remote === local);
  if (!sameMachine) return false;
  const hostName = normalizeAddress(hostHeaderName(headers.host));
  return hostName === 'localhost' || isLoopbackAddress(hostName) || (local !== '' && hostName === local);
};

const readBearer = (req) => {
  const header = req?.headers?.authorization;
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string') return null;
  const match = value.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
};

// Returns `authenticate(req)`: true only for the configured token on a direct
// local request. Without a configured token it always returns false.
export const createLocalCliAuth = (token) => {
  const expected = typeof token === 'string' && token.startsWith(CLI_TOKEN_PREFIX) && token.length > CLI_TOKEN_PREFIX.length
    ? crypto.createHash('sha256').update(token).digest()
    : null;
  return {
    enabled: expected !== null,
    authenticate(req) {
      if (!expected) return false;
      const candidate = readBearer(req);
      if (!candidate || !candidate.startsWith(CLI_TOKEN_PREFIX)) return false;
      // Hash first so the comparison is constant time for any input length.
      const candidateHash = crypto.createHash('sha256').update(candidate).digest();
      if (!crypto.timingSafeEqual(candidateHash, expected)) return false;
      return isDirectLocalRequest(req);
    },
  };
};
