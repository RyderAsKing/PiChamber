import { isAllowedUiCorsOrigin } from '../server/cors.js';
import { PACKAGED_CLIENT_ORIGINS } from './packaged-client-origins.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
// Proxied dev-server traffic: it carries no PiChamber credentials (the proxy
// strips them) and the dev server's own pages may send any Origin.
const PREVIEW_PROXY_PREFIX = '/api/preview/proxy/';
const LOOPBACK_NAMES = ['localhost', '127.0.0.1', '[::1]'];
const STATUS_TEXT = { 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 500: 'Internal Server Error', 503: 'Service Unavailable' };

const originOf = (value) => {
  try {
    return new URL(value).origin;
  } catch {
    return '';
  }
};

const firstValue = (header) => (typeof header === 'string' ? header.split(',')[0].trim() : '');

const rejectWebSocketUpgrade = (socket, statusCode, message) => {
  if (socket.destroyed) return;
  socket.end([
    `HTTP/1.1 ${statusCode} ${STATUS_TEXT[statusCode]}`,
    'Connection: close',
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(message)}`,
    '',
    message,
  ].join('\r\n'), () => socket.destroy());
};

/**
 * `getPublicUrl` is the configured public URL (PICHAMBER_PUBLIC_URL / serve
 * --public-url): pages served from it are PiChamber's own even when a reverse
 * proxy rewrites Host and sends no X-Forwarded-Host.
 */
export const createRequestSecurityRuntime = ({ getPublicUrl = () => null } = {}) => {
  const ownOrigins = (req) => {
    const origins = new Set();
    const protocol = firstValue(req.headers['x-forwarded-proto']).toLowerCase() || (req.socket?.encrypted ? 'https' : 'http');
    const host = firstValue(req.headers['x-forwarded-host']) || (req.headers.host ?? '').trim();
    const address = host && URL.canParse(`${protocol}://${host}`) ? new URL(`${protocol}://${host}`) : null;
    if (address) {
      origins.add(address.origin);
      if (LOOPBACK_NAMES.includes(address.hostname)) {
        for (const name of LOOPBACK_NAMES) origins.add(originOf(`${protocol}://${name}${address.port ? `:${address.port}` : ''}`));
      }
    }
    const publicUrl = getPublicUrl();
    if (publicUrl) origins.add(originOf(publicUrl));
    return origins;
  };

  /** Whether `origin` is where this request's PiChamber is served from, or a packaged client. */
  const isOwnOrigin = (req, origin) => {
    if (PACKAGED_CLIENT_ORIGINS.has(origin)) return true;
    const normalized = originOf(origin);
    return Boolean(normalized) && ownOrigins(req).has(normalized);
  };

  const isRequestOriginAllowed = (req) => isOwnOrigin(req, (req.headers.origin ?? '').trim());

  // A request another site's page started. Browsers always send Origin on
  // WebSocket upgrades and on POST, PUT, PATCH, and DELETE, and pages cannot
  // set it, so a page elsewhere cannot pass as PiChamber. Allowed: no Origin
  // (not a browser page), PiChamber's own origin, packaged clients, loopback
  // pages (the same origins CORS allows), and requests the browser marks
  // same-origin (`Sec-Fetch-Site`, for proxies that rewrite Host). This is the
  // only origin rule while UI auth is off; DNS rebinding is not caught.
  const isCrossSiteRequest = (req) => {
    const origin = (req.headers.origin ?? '').trim();
    if (!origin || req.headers['sec-fetch-site'] === 'same-origin') return false;
    return !isAllowedUiCorsOrigin(origin) && !isRequestOriginAllowed(req);
  };

  // Refuses state-changing HTTP requests from other sites, whatever the auth
  // mode. Reads stay open: CORS keeps their responses from other sites.
  const rejectCrossSiteRequests = (req, res, next) => {
    const exempt = SAFE_METHODS.has(req.method) || (req.originalUrl || req.url).startsWith(PREVIEW_PROXY_PREFIX);
    if (!exempt && isCrossSiteRequest(req)) return res.status(403).json({ error: 'Invalid origin' });
    next();
  };

  /** Whether an upgrade request may open a socket here. With UI auth on, it must name its origin. */
  const isUpgradeOriginAllowed = (req, uiAuthEnabled) => (
    uiAuthEnabled ? isRequestOriginAllowed(req) : !isCrossSiteRequest(req)
  );

  return { isOwnOrigin, isRequestOriginAllowed, isUpgradeOriginAllowed, isCrossSiteRequest, rejectWebSocketUpgrade, rejectCrossSiteRequests };
};
