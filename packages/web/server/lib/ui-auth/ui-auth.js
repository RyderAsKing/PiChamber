import crypto from 'crypto';
import { promisify } from 'util';
import { EncryptJWT, jwtDecrypt, SignJWT, jwtVerify } from 'jose';
import { createUiPasskeys } from './ui-passkeys.js';
import { getOrCreateJwtSecret, persistJwtSecret } from './jwt-secret.js';
import { createLocalCliAuth } from './local-cli-auth.js';
import {
  computeUiPasswordBinding,
  deriveUiPasswordHash,
  normalizeUiPassword,
  parseUiPasswordVerifier,
} from './ui-password-verifier.js';

const SESSION_COOKIE_NAME = 'oc_ui_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const TRUSTED_DEVICE_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const URL_AUTH_TOKEN_TTL_MS = 60 * 1000;
const URL_AUTH_TOKEN_PREFIX = 'oc_url_';

const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_ATTEMPTS = Number(process.env.PICHAMBER_RATE_LIMIT_MAX_ATTEMPTS) || 10;
const RATE_LIMIT_LOCKOUT_MS = 15 * 60 * 1000;
const RATE_LIMIT_CLEANUP_MS = 60 * 60 * 1000;
const RATE_LIMIT_NO_IP_MAX_ATTEMPTS = Number(process.env.PICHAMBER_RATE_LIMIT_NO_IP_MAX_ATTEMPTS) || 3;

const loginRateLimiter = new Map();
let rateLimitCleanupTimer = null;

const rateLimitLocks = new Map();

const getClientIp = (req) => {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string') {
    const ip = forwarded.split(',')[0].trim();
    if (ip.startsWith('::ffff:')) {
      return ip.substring(7);
    }
    return ip;
  }

  const ip = req.ip || req.connection?.remoteAddress;
  if (ip) {
    if (ip.startsWith('::ffff:')) {
      return ip.substring(7);
    }
    return ip;
  }
  return null;
};

const normalizeSocketIp = (value) => {
  if (typeof value !== 'string' || !value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('::ffff:')) return trimmed.substring(7);
  return trimmed;
};

// The socket address is the unspoofable peer of the TCP connection
// (`trust proxy` rewrites `req.ip` from X-Forwarded-For, and Tailscale
// Serve/Funnel forwards from loopback while passing attacker-supplied XFF
// through). A per-client bucket alone lets a public attacker rotate XFF
// for a fresh bucket per guess, so every login attempt is ALSO counted
// against the socket bucket below.
const getSocketIp = (req) => normalizeSocketIp(req.socket?.remoteAddress || req.connection?.remoteAddress);

const getRateLimitKey = (req) => {
  const ip = getClientIp(req);
  if (ip) return ip;
  return 'rate-limit:no-ip';
};

const getSocketRateLimitKey = (req) => {
  const ip = getSocketIp(req);
  if (ip) return `rate-limit:socket:${ip}`;
  return 'rate-limit:no-socket';
};

// Socket bucket: 5x the per-client limit in the same window. One socket
// (one Tailscale forwarder, one NAT, one reverse proxy) legitimately
// multiplexes many clients, so it needs headroom — but the total guesses
// per socket per window stay bounded, which is what stops XFF rotation.
const RATE_LIMIT_SOCKET_MULTIPLIER = 5;

const getRateLimitConfig = (key) => {
  if (key === 'rate-limit:no-ip' || key === 'rate-limit:no-socket') {
    return {
      maxAttempts: RATE_LIMIT_NO_IP_MAX_ATTEMPTS,
      windowMs: RATE_LIMIT_WINDOW_MS
    };
  }
  if (key.startsWith('rate-limit:socket:')) {
    return {
      maxAttempts: RATE_LIMIT_MAX_ATTEMPTS * RATE_LIMIT_SOCKET_MULTIPLIER,
      windowMs: RATE_LIMIT_WINDOW_MS
    };
  }
  return {
    maxAttempts: RATE_LIMIT_MAX_ATTEMPTS,
    windowMs: RATE_LIMIT_WINDOW_MS
  };
};

const acquireRateLimitLock = async (key) => {
  const prev = rateLimitLocks.get(key) || Promise.resolve();
  const curr = prev.then(() => rateLimitLocks.delete(key));
  rateLimitLocks.set(key, curr);
  await curr;
};

const checkSingleRateLimitBucket = async (key) => {
  await acquireRateLimitLock(key);

  const now = Date.now();
  const { maxAttempts } = getRateLimitConfig(key);

  let record;
  try {
    record = loginRateLimiter.get(key);
  } catch (err) {
    console.error('[RateLimit] Failed to get record', { key, error: err.message });
    return {
      allowed: true,
      limit: maxAttempts,
      remaining: maxAttempts,
      reset: Math.ceil((now + RATE_LIMIT_WINDOW_MS) / 1000)
    };
  }

  if (record?.lockedUntil && now < record.lockedUntil) {
    return {
      allowed: false,
      retryAfter: Math.ceil((record.lockedUntil - now) / 1000),
      locked: true,
      limit: maxAttempts,
      remaining: 0,
      reset: Math.ceil(record.lockedUntil / 1000)
    };
  }

  if (record?.lockedUntil && now >= record.lockedUntil) {
    try {
      loginRateLimiter.delete(key);
    } catch (err) {
      console.error('[RateLimit] Failed to delete expired record', { key, error: err.message });
    }
  }

  if (!record || now - record.lastAttempt > RATE_LIMIT_WINDOW_MS) {
    return {
      allowed: true,
      limit: maxAttempts,
      remaining: maxAttempts,
      reset: Math.ceil((now + RATE_LIMIT_WINDOW_MS) / 1000)
    };
  }

  if (record.count >= maxAttempts) {
    const lockedUntil = now + RATE_LIMIT_LOCKOUT_MS;
    try {
      loginRateLimiter.set(key, { count: record.count + 1, lastAttempt: now, lockedUntil });
    } catch (err) {
      console.error('[RateLimit] Failed to set lockout', { key, error: err.message });
    }
    return {
      allowed: false,
      retryAfter: Math.ceil(RATE_LIMIT_LOCKOUT_MS / 1000),
      locked: true,
      limit: maxAttempts,
      remaining: 0,
      reset: Math.ceil(lockedUntil / 1000)
    };
  }

  const remaining = maxAttempts - record.count;
  const reset = Math.ceil((record.lastAttempt + RATE_LIMIT_WINDOW_MS) / 1000);
  return {
    allowed: true,
    limit: maxAttempts,
    remaining,
    reset
  };
};

// Dual-bucket gate: the per-client bucket (XFF-derived, for UX behind legit
// proxies) AND the socket bucket (unspoofable peer address) are both
// checked. An attempt is refused if EITHER bucket is exhausted, so rotating
// X-Forwarded-For from one socket still hits the socket lockout.
const checkRateLimit = async (req) => {
  const clientResult = await checkSingleRateLimitBucket(getRateLimitKey(req));
  const socketResult = await checkSingleRateLimitBucket(getSocketRateLimitKey(req));
  if (!clientResult.allowed) return clientResult;
  if (!socketResult.allowed) return socketResult;
  return {
    allowed: true,
    limit: clientResult.limit,
    remaining: Math.min(clientResult.remaining, socketResult.remaining),
    reset: Math.max(clientResult.reset, socketResult.reset),
  };
};

const recordSingleFailedAttempt = async (key) => {
  await acquireRateLimitLock(key);

  const now = Date.now();
  const record = loginRateLimiter.get(key);

  if (!record || now - record.lastAttempt > RATE_LIMIT_WINDOW_MS) {
    try {
      loginRateLimiter.set(key, { count: 1, lastAttempt: now });
    } catch (err) {
      console.error('[RateLimit] Failed to record attempt', { key, error: err.message });
    }
  } else {
    const newCount = record.count + 1;
    try {
      loginRateLimiter.set(key, { count: newCount, lastAttempt: now });
    } catch (err) {
      console.error('[RateLimit] Failed to record attempt', { key, error: err.message });
    }
  }
};

const recordFailedAttempt = async (req) => {
  await recordSingleFailedAttempt(getRateLimitKey(req));
  await recordSingleFailedAttempt(getSocketRateLimitKey(req));
};

// Success clears only the per-client bucket. The socket bucket is shared
// (Tailscale Serve/Funnel multiplexes every client onto loopback), so
// clearing it here would let one legitimate login wipe out an attacker's
// accumulated guesses. It decays via window/lockout expiry only.
const clearRateLimit = async (req) => {
  const key = getRateLimitKey(req);
  await acquireRateLimitLock(key);

  try {
    loginRateLimiter.delete(key);
  } catch (err) {
    console.error('[RateLimit] Failed to clear', { key, error: err.message });
  }
};

const cleanupRateLimitRecords = () => {
  const now = Date.now();
  for (const [key, record] of loginRateLimiter.entries()) {
    const isExpired = record.lockedUntil && now >= record.lockedUntil;
    const isStale = now - record.lastAttempt > RATE_LIMIT_CLEANUP_MS;
    if (isExpired || isStale) {
      try {
        loginRateLimiter.delete(key);
      } catch (err) {
        console.error('[RateLimit] Cleanup failed', { key, error: err.message });
      }
    }
  }
};

const startRateLimitCleanup = () => {
  if (!rateLimitCleanupTimer) {
    rateLimitCleanupTimer = setInterval(cleanupRateLimitRecords, RATE_LIMIT_CLEANUP_MS);
    if (rateLimitCleanupTimer && typeof rateLimitCleanupTimer.unref === 'function') {
      rateLimitCleanupTimer.unref();
    }
  }
};

const stopRateLimitCleanup = () => {
  if (rateLimitCleanupTimer) {
    clearInterval(rateLimitCleanupTimer);
    rateLimitCleanupTimer = null;
  }
};

const isSecureRequest = (req) => {
  if (req.secure) {
    return true;
  }
  const forwardedProto = req.headers['x-forwarded-proto'];
  if (typeof forwardedProto === 'string') {
    const firstProto = forwardedProto.split(',')[0]?.trim().toLowerCase();
    return firstProto === 'https';
  }
  return false;
};

const parseCookies = (cookieHeader) => {
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return {};
  }

  return cookieHeader.split(';').reduce((acc, segment) => {
    const [name, ...rest] = segment.split('=');
    if (!name) {
      return acc;
    }
    const key = name.trim();
    if (!key) {
      return acc;
    }
    const value = rest.join('=').trim();
    try {
      acc[key] = decodeURIComponent(value || '');
    } catch {
      acc[key] = value || '';
    }
    return acc;
  }, {});
};

const getBearerTokenFromRequest = (req) => {
  const header = req?.headers?.authorization;
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value === 'string') {
    const match = value.match(/^Bearer\s+(.+)$/i);
    const token = match?.[1]?.trim() || '';
    if (token) return token;
  }
  return null;
};

const getUrlAuthTokenFromRequest = (req) => {
  const queryToken = req?.query?.oc_url_token;
  let token = Array.isArray(queryToken) ? queryToken[0] : queryToken;
  if (typeof token !== 'string' && typeof req?.url === 'string') {
    try {
      token = new URL(req.url, 'http://localhost').searchParams.get('oc_url_token') || undefined;
    } catch {
      token = undefined;
    }
  }
  return typeof token === 'string' && token.trim() ? token.trim() : null;
};

const getRequestPathname = (req) => {
  const rawUrl = req?.originalUrl || req?.url;
  if (typeof rawUrl === 'string' && rawUrl) {
    try {
      return new URL(rawUrl, 'http://localhost').pathname;
    } catch {
      // Fall through to Express' derived path fields.
    }
  }
  if (typeof req?.baseUrl === 'string' && req.baseUrl && typeof req?.path === 'string' && req.path) {
    return `${req.baseUrl}${req.path}`.replace(/\/+/g, '/');
  }
  if (typeof req?.path === 'string' && req.path) return req.path;
  return '';
};

const isWebSocketUpgrade = (req) => {
  const upgrade = req?.headers?.upgrade;
  const upgradeValue = Array.isArray(upgrade) ? upgrade[0] : upgrade;
  return String(upgradeValue || '').toLowerCase() === 'websocket';
};

const EVENT_STREAM_PATH = '/api/pi/events';

// The Files viewer hands this to <img>/<iframe> for images and PDFs; a
// bearer-only client such as the mobile app has no session cookie to fall
// back on, so it takes the short-lived URL token. `/api/fs/serve/*` stays off
// the list: it renders workspace HTML with scripts, which could read the
// token from its own URL and use it elsewhere.
const isUrlAuthFileAssetPath = (pathname) => pathname === '/api/fs/raw';

const isUrlAuthReadableHttpPath = (pathname) => pathname === EVENT_STREAM_PATH
  || isUrlAuthFileAssetPath(pathname);

const isEventStreamRequest = (req) => {
  const method = typeof req?.method === 'string' ? req.method.toUpperCase() : 'GET';
  return method === 'GET' && getRequestPathname(req) === EVENT_STREAM_PATH;
};

const URL_AUTH_WEBSOCKET_PATHS = new Set([
  '/api/terminal/ws',
  '/api/stt/ws',
  '/api/server-browser/ws',
]);

const isUrlAuthWebSocketPath = (pathname) => URL_AUTH_WEBSOCKET_PATHS.has(pathname);

const canUseUrlAuthTokenForRequest = (req) => {
  const method = typeof req?.method === 'string' ? req.method.toUpperCase() : 'GET';
  const pathname = getRequestPathname(req);
  if (isWebSocketUpgrade(req)) {
    return isUrlAuthWebSocketPath(pathname);
  }
  return method === 'GET' && isUrlAuthReadableHttpPath(pathname);
};

const buildCookie = ({
  name,
  value,
  maxAge,
  secure,
}) => {
  const attributes = [
    `${name}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
  ];

  if (typeof maxAge === 'number') {
    attributes.push(`Max-Age=${Math.max(0, Math.floor(maxAge))}`);
  }

  const expires = maxAge === 0
    ? 'Thu, 01 Jan 1970 00:00:00 GMT'
    : new Date(Date.now() + maxAge * 1000).toUTCString();

  attributes.push(`Expires=${expires}`);

  if (secure) {
    attributes.push('Secure');
  }

  return attributes.join('; ');
};

const normalizePassword = normalizeUiPassword;

const isTrustedDeviceRequest = (value) => value === true;

// Principal of a request authenticated by the local CLI token. It has the
// client form so the client-principal paths (live tracking, auth context)
// treat it like any bearer client; no stored client has this ID.
const CLI_PRINCIPAL = 'client:pichamber-local-cli';

// `password` is the plain-text UI password. `passwordVerifier` (see
// ui-password-verifier.js) protects the UI with a password the server never
// sees; a plain-text password wins when both are given. An unusable verifier
// throws so a relaunch never comes up unprotected. `cliToken` enables the
// local CLI bearer token (see local-cli-auth.js).
export const createUiAuth = ({
  password,
  passwordVerifier = null,
  cliToken = null,
  cookieName = SESSION_COOKIE_NAME,
  sessionTtlMs = SESSION_TTL_MS,
  // The configured public URL; passkey ceremonies accept it as an origin.
  getPublicUrl = () => null,
  clientAuthController = null,
  requireClientAuth = false,
  liveRevocation = null,
} = {}) => {
  const normalizedPassword = normalizePassword(password);
  const verifier = normalizedPassword || passwordVerifier == null || passwordVerifier === ''
    ? null
    : parseUiPasswordVerifier(passwordVerifier);
  if (!normalizedPassword && passwordVerifier != null && passwordVerifier !== '' && !verifier) {
    throw new Error('The UI password verifier is not valid; refusing to start without UI authentication.');
  }
  const localCliAuth = createLocalCliAuth(cliToken);
  let jwtSecret = getOrCreateJwtSecret();
  // Set by the password branch; lets the shared URL-token establishment path
  // re-validate UI-session principals against the current signing secret.
  let verifySessionToken = null;

  const getUrlAuthEncryptionKey = () => crypto.createHash('sha256').update(jwtSecret).digest();

  const issueUrlAuthTokenForSession = async (sessionToken) => {
    const expiresAt = Date.now() + URL_AUTH_TOKEN_TTL_MS;
    const encryptedToken = await new EncryptJWT({ type: 'url-auth', sessionToken })
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .setIssuedAt()
      .setExpirationTime(Math.floor(expiresAt / 1000))
      .encrypt(getUrlAuthEncryptionKey());
    // A client counts `expiresInMs` on its own clock; `expiresAt` is for older ones.
    return { token: `${URL_AUTH_TOKEN_PREFIX}${encryptedToken}`, expiresAt, expiresInMs: URL_AUTH_TOKEN_TTL_MS };
  };

  const isPrincipalValidForEstablishment = async (sessionToken) => {
    if (typeof sessionToken !== 'string' || sessionToken.length === 0) return false;
    // The local CLI token is bound to direct local requests; a URL token
    // minted from it would work from anywhere, so it never establishes one.
    if (sessionToken === CLI_PRINCIPAL) return false;
    if (sessionToken.startsWith('client:')) {
      if (typeof clientAuthController?.isClientValid !== 'function') return true;
      try {
        return await clientAuthController.isClientValid(sessionToken.slice('client:'.length)) === true;
      } catch {
        return false;
      }
    }
    if (typeof verifySessionToken !== 'function') return true;
    try {
      return await verifySessionToken(sessionToken) === true;
    } catch {
      return false;
    }
  };

  const authenticateUrlAuthToken = async (req) => {
    if (!canUseUrlAuthTokenForRequest(req)) return null;
    const token = getUrlAuthTokenFromRequest(req);
    if (!token || !token.startsWith(URL_AUTH_TOKEN_PREFIX)) return null;
    try {
      const { payload } = await jwtDecrypt(token.slice(URL_AUTH_TOKEN_PREFIX.length), getUrlAuthEncryptionKey(), {
        keyManagementAlgorithms: ['dir'],
        contentEncryptionAlgorithms: ['A256GCM'],
      });
      if (payload.type !== 'url-auth' || typeof payload.sessionToken !== 'string' || !payload.sessionToken) return null;
      // The 60-second token TTL gates establishment only; it is not a
      // connection lifetime grant. Re-validate the embedded principal against
      // the credential store (revocation) and the current signing secret
      // (global invalidation) so a token minted before either event is denied
      // at open time — the mint/open race.
      if (!await isPrincipalValidForEstablishment(payload.sessionToken)) return null;
      return { ok: true, sessionToken: payload.sessionToken };
    } catch {
      return null;
    }
  };

  const authenticateClientRequest = async (req, { allowUrlToken = true } = {}) => {
    if (localCliAuth.authenticate(req)) {
      return { ok: true, sessionToken: CLI_PRINCIPAL };
    }
    if (allowUrlToken) {
      const urlAuth = await authenticateUrlAuthToken(req);
      if (urlAuth) return urlAuth;
    }
    const token = getBearerTokenFromRequest(req);
    if (!token || typeof clientAuthController?.authenticateBearerToken !== 'function') {
      return null;
    }
    try {
      const result = await clientAuthController.authenticateBearerToken(token, req);
      if (result?.ok) {
        return result;
      }
      return null;
    } catch {
      return null;
    }
  };

  const clientSessionToken = (clientAuth) => {
    const raw = clientAuth?.sessionToken || clientAuth?.clientId || clientAuth?.id;
    if (typeof raw === 'string' && (raw.startsWith('client:') || raw.startsWith('url:'))) return raw;
    return typeof raw === 'string' && raw.length > 0 ? `client:${raw}` : 'client:authenticated';
  };

  const clientAuthClientId = (clientAuth) => {
    const raw = clientAuth?.client?.id || clientAuth?.clientId || clientAuth?.id || clientAuth?.sessionToken;
    if (typeof raw !== 'string' || raw.length === 0) return null;
    return raw.startsWith('client:') ? raw.slice('client:'.length) : raw;
  };

  const clientAuthContext = (clientAuth) => ({
    type: 'client',
    token: clientSessionToken(clientAuth),
    clientId: clientAuthClientId(clientAuth),
    client: clientAuth?.client || null,
  });

  // Live revocation at the auth-owning boundary: a successfully authenticated
  // SSE event-stream request is tracked under the principal derived from its
  // verified credential (never a client-supplied ID), so a later revocation
  // or global invalidation can close it. Lifetime is governed by the tracker,
  // not by the 60-second URL token TTL used to establish the connection.
  // `generation` must be the coordinator generation captured BEFORE the
  // caller's first auth await; a stale value reject-closes the late
  // registration (verify-registration race) without trusting the principal.
  const trackEventStreamPrincipal = (req, res, principal, generation) => {
    if (!liveRevocation || typeof liveRevocation.trackLiveConnection !== 'function') return;
    if (!isEventStreamRequest(req)) return;
    if (typeof principal !== 'string' || principal.length === 0) return;
    let entry;
    try {
      entry = liveRevocation.trackLiveConnection({
        principal,
        close: () => {
          if (res.destroyed || res.writableEnded) return;
          res.destroy();
        },
        generation,
      });
    } catch {
      return;
    }
    // Rejected registrations (revoked/stale-generation/over-limit/disposed)
    // already destroyed the response via close(); attaching end() is still
    // safe (inactive entries are no-ops) and covers the natural-close path.
    res.once?.('close', () => entry.end());
  };

  const captureLiveGeneration = () => {
    try {
      if (typeof liveRevocation?.getGeneration === 'function') return liveRevocation.getGeneration();
    } catch {
    }
    return undefined;
  };

  if (!normalizedPassword && !verifier) {
    const setSessionCookie = (req, res, token, ttlMs = sessionTtlMs) => {
      const secure = isSecureRequest(req);
      const maxAgeSeconds = Math.floor(ttlMs / 1000);
      const header = buildCookie({
        name: cookieName,
        value: encodeURIComponent(token),
        maxAge: maxAgeSeconds,
        secure,
      });
      res.setHeader('Set-Cookie', header);
    };

    const ensureSessionToken = async (req, res) => {
      const cookies = parseCookies(req.headers.cookie);
      if (cookies[cookieName]) {
        return cookies[cookieName];
      }
      const token = crypto.randomBytes(32).toString('base64url');
      setSessionCookie(req, res, token, sessionTtlMs);
      return token;
    };

    const requireAuth = async (req, res, next) => {
      if (!requireClientAuth) {
        return next();
      }
      if (req.method === 'OPTIONS') {
        return next();
      }
      const generation = captureLiveGeneration();
      const clientAuth = await authenticateClientRequest(req);
      if (clientAuth) {
        trackEventStreamPrincipal(req, res, clientSessionToken(clientAuth), generation);
        return next();
      }
      return res.status(401).json({ error: 'Client authentication required', locked: true, clientAuthRequired: true });
    };

    const requireSessionAuth = async (req, res, next) => {
      if (!requireClientAuth) {
        return next();
      }
      if (req.method === 'OPTIONS') {
        return next();
      }
      return res.status(401).json({ error: 'UI session authentication required', locked: true });
    };

    const resolveAuthContext = async (req, res, { allowClientAuth = true, allowUrlToken = true } = {}) => {
      const cookies = parseCookies(req.headers.cookie);
      if (cookies[cookieName]) {
        return { type: 'session', token: cookies[cookieName] };
      }
      if (allowClientAuth) {
        const clientAuth = await authenticateClientRequest(req, { allowUrlToken });
        if (clientAuth) return clientAuthContext(clientAuth);
      }
      if (!requireClientAuth) {
        const token = await ensureSessionToken(req, res);
        return { type: 'session', token };
      }
      return null;
    };

    return {
      enabled: false,
      requireAuth,
      requireSessionAuth,
      resolveAuthContext,
      handleSessionStatus: async (req, res) => {
        if (requireClientAuth) {
          const clientAuth = await authenticateClientRequest(req);
          if (clientAuth) {
            return res.json({ authenticated: true, disabled: true, scope: 'client' });
          }
          return res.status(401).json({ authenticated: false, locked: true, clientAuthRequired: true });
        }
        res.json({ authenticated: true, disabled: true });
      },
      handleSessionCreate: (_req, res) => {
        res.status(400).json({ error: 'UI password not configured' });
      },
      handleUrlAuthToken: async (req, res) => {
        const clientAuth = await authenticateClientRequest(req, { allowUrlToken: false });
        if (clientAuth) {
          res.setHeader('Cache-Control', 'no-store');
          return res.json(await issueUrlAuthTokenForSession(clientSessionToken(clientAuth)));
        }
        if (requireClientAuth) {
          return res.status(401).json({ error: 'Client authentication required', locked: true, clientAuthRequired: true });
        }
        const sessionToken = await ensureSessionToken(req, res);
        res.setHeader('Cache-Control', 'no-store');
        return res.json(await issueUrlAuthTokenForSession(sessionToken));
      },
      handlePasskeyStatus: (_req, res) => {
        res.json({ enabled: false, hasPasskeys: false, passkeyCount: 0, rpID: null });
      },
      handlePasskeyRegistrationOptions: (_req, res) => {
        res.status(400).json({ error: 'UI password not configured' });
      },
      handlePasskeyRegistrationVerify: (_req, res) => {
        res.status(400).json({ error: 'UI password not configured' });
      },
      handlePasskeyAuthenticationOptions: (_req, res) => {
        res.status(400).json({ error: 'UI password not configured' });
      },
      handlePasskeyAuthenticationVerify: (_req, res) => {
        res.status(400).json({ error: 'UI password not configured' });
      },
      handlePasskeyList: (_req, res) => {
        res.json({ passkeys: [] });
      },
      handlePasskeyRevoke: (_req, res) => {
        res.status(400).json({ error: 'UI password not configured' });
      },
      handleResetAuth: (_req, res) => {
        res.status(400).json({ error: 'UI password not configured' });
      },
      ensureSessionToken: async (req, res) => {
        const clientAuth = await authenticateClientRequest(req);
        if (clientAuth) return clientSessionToken(clientAuth);
        return ensureSessionToken(req, res);
      },
      dispose: () => {

      },
    };
  }

  const salt = verifier ? verifier.salt : crypto.randomBytes(16);
  const expectedHash = verifier ? verifier.hash : deriveUiPasswordHash(normalizedPassword, salt);
  // Passkeys are bound to the password. With a verifier the plain text is
  // unknown: use the binding the CLI computed (the same value a plain-text
  // start produces), else one derived from the hash. After a signing-secret
  // rotation only the hash-derived form can be recomputed.
  const computePasswordBinding = ({ rotated = false } = {}) => {
    if (normalizedPassword) return computeUiPasswordBinding(jwtSecret, normalizedPassword);
    if (verifier.passwordBinding && !rotated) return verifier.passwordBinding;
    return computeUiPasswordBinding(jwtSecret, `verifier:${expectedHash.toString('hex')}`);
  };
  let passwordBinding = computePasswordBinding();
  const resolveSessionTtlMs = (trustDevice) => (trustDevice ? TRUSTED_DEVICE_SESSION_TTL_MS : sessionTtlMs);
  let passkeyController = createUiPasskeys({
    passwordBinding,
    getPublicUrl,
  });

  const rebuildPasskeyController = () => {
    passkeyController.dispose();
    passwordBinding = computePasswordBinding({ rotated: true });
    passkeyController = createUiPasskeys({
      passwordBinding,
      getPublicUrl,
    });
  };

  const rotateJwtSecret = () => {
    const nextSecret = crypto.randomBytes(32).toString('hex');
    jwtSecret = persistJwtSecret(nextSecret);
    rebuildPasskeyController();
  };

  const getTokenFromRequest = (req) => {
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[cookieName]) {
      return cookies[cookieName];
    }
    return null;
  };

  const setSessionCookie = (req, res, token, ttlMs) => {
    const secure = isSecureRequest(req);
    const maxAgeSeconds = Math.floor(ttlMs / 1000);
    const header = buildCookie({
      name: cookieName,
      value: encodeURIComponent(token),
      maxAge: maxAgeSeconds,
      secure,
    });
    res.setHeader('Set-Cookie', header);
  };

  const clearSessionCookie = (req, res) => {
    const secure = isSecureRequest(req);
    const header = buildCookie({
      name: cookieName,
      value: '',
      maxAge: 0,
      secure,
    });
    res.setHeader('Set-Cookie', header);
  };

  // Async scrypt keeps the N=16384 key derivation off the event loop; a login
  // attempt must not stall SSE frames and API traffic for its full duration.
  const scryptAsync = promisify(crypto.scrypt);
  const verifyPassword = async (candidate) => {
    if (!candidate) {
      return false;
    }
    const normalizedCandidate = normalizePassword(candidate);
    if (!normalizedCandidate) {
      return false;
    }
    try {
      const candidateHash = await scryptAsync(normalizedCandidate, salt, 64);
      return crypto.timingSafeEqual(candidateHash, expectedHash);
    } catch {
      return false;
    }
  };

  const isSessionValid = async (token) => {
    if (!token) {
      return false;
    }
    try {
      await jwtVerify(token, jwtSecret);
      return true;
    } catch {
      return false;
    }
  };
  verifySessionToken = isSessionValid;

  const issueSession = async (req, res, { trustDevice = false } = {}) => {
    const ttlMs = resolveSessionTtlMs(trustDevice);
    const token = await new SignJWT({ type: 'ui-session' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime(ttlMs / 1000 + 's')
      .sign(jwtSecret);
    setSessionCookie(req, res, token, ttlMs);
    return token;
  };

  startRateLimitCleanup();

  const respondUnauthorized = (req, res) => {
    res.status(401);
    const acceptsJson = req.headers.accept?.includes('application/json');
    if (acceptsJson || req.path?.startsWith('/api')) {
      res.json({ error: 'UI authentication required', locked: true });
    } else {
      res.type('text/plain').send('Authentication required');
    }
  };

  const requireAuth = async (req, res, next) => {
    if (req.method === 'OPTIONS') {
      return next();
    }
    // Deterministic verify-registration barrier: capture the live generation
    // before the first await so a global invalidation racing verification is
    // rejected at track time. Per-principal revokes are covered by the
    // coordinator's revoked-ID memory even without the generation.
    const generation = captureLiveGeneration();
    const token = getTokenFromRequest(req);
    if (await isSessionValid(token)) {
      trackEventStreamPrincipal(req, res, token, generation);
      return next();
    }
    const clientAuth = await authenticateClientRequest(req);
    if (clientAuth) {
      trackEventStreamPrincipal(req, res, clientSessionToken(clientAuth), generation);
      return next();
    }
    clearSessionCookie(req, res);
    return respondUnauthorized(req, res);
  };

  const requireSessionAuth = async (req, res, next) => {
    if (req.method === 'OPTIONS') {
      return next();
    }
    const token = getTokenFromRequest(req);
    if (await isSessionValid(token)) {
      return next();
    }
    clearSessionCookie(req, res);
    return respondUnauthorized(req, res);
  };

  const handleSessionStatus = async (req, res) => {
    // An explicit bearer credential decides the answer on its own. Native
    // clients probe with the token their runtime transport will actually use;
    // falling back to the ambient session cookie here masked revoked tokens
    // (cookie said "authenticated", every bearer-only API call then 401'd).
    const authorization = req.headers?.authorization;
    const hasBearer = typeof authorization === 'string' && authorization.toLowerCase().startsWith('bearer ');
    if (hasBearer) {
      const clientAuth = await authenticateClientRequest(req, { allowUrlToken: false });
      if (clientAuth) {
        res.json({ authenticated: true, scope: 'client' });
        return;
      }
      res.status(401).json({ authenticated: false, locked: true });
      return;
    }
    const token = getTokenFromRequest(req);
    if (await isSessionValid(token)) {
      res.json({ authenticated: true });
      return;
    }
    const clientAuth = await authenticateClientRequest(req);
    if (clientAuth) {
      res.json({ authenticated: true, scope: 'client' });
      return;
    }
    clearSessionCookie(req, res);
    res.status(401).json({ authenticated: false, locked: true });
  };

  const resolveAuthenticatedSessionToken = async (req, { allowUrlToken = true } = {}) => {
    const token = getTokenFromRequest(req);
    if (await isSessionValid(token)) {
      return token;
    }
    const clientAuth = await authenticateClientRequest(req, { allowUrlToken });
    return clientAuth ? clientSessionToken(clientAuth) : null;
  };

  const resolveAuthContext = async (req, _res, { allowClientAuth = true, allowUrlToken = true } = {}) => {
    const token = getTokenFromRequest(req);
    if (await isSessionValid(token)) {
      return { type: 'session', token };
    }
    if (!allowClientAuth) return null;
    const clientAuth = await authenticateClientRequest(req, { allowUrlToken });
    return clientAuth ? clientAuthContext(clientAuth) : null;
  };

  const handleUrlAuthToken = async (req, res) => {
    const sessionToken = await resolveAuthenticatedSessionToken(req, { allowUrlToken: false });
    if (!sessionToken) {
      clearSessionCookie(req, res);
      return respondUnauthorized(req, res);
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.json(await issueUrlAuthTokenForSession(sessionToken));
  };

  const handleSessionCreate = async (req, res) => {
    const rateLimitResult = await checkRateLimit(req);

    res.setHeader('X-RateLimit-Limit', rateLimitResult.limit);
    res.setHeader('X-RateLimit-Remaining', rateLimitResult.remaining);
    res.setHeader('X-RateLimit-Reset', rateLimitResult.reset);

    if (!rateLimitResult.allowed) {
      res.setHeader('Retry-After', rateLimitResult.retryAfter);
      res.status(429).json({ 
        error: 'Too many login attempts, please try again later',
        retryAfter: rateLimitResult.retryAfter 
      });
      return;
    }

    const candidate = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!(await verifyPassword(candidate))) {
      await recordFailedAttempt(req);
      clearSessionCookie(req, res);
      res.status(401).json({ error: 'Invalid credentials' });
      return;
    }

    await clearRateLimit(req);

    const trustDevice = isTrustedDeviceRequest(req.body?.trustDevice);
    const ttlMs = resolveSessionTtlMs(trustDevice);
    await issueSession(req, res, { trustDevice });
    let clientTokenResult = null;
    if (req.body?.issueClientToken === true && typeof clientAuthController?.createClient === 'function') {
      clientTokenResult = await clientAuthController.createClient({
        label: req.body?.clientLabel,
        expiresAt: new Date(Date.now() + ttlMs).toISOString(),
        clientKind: req.body?.clientKind,
        dedupeKey: req.body?.dedupeKey,
        authMethod: 'password',
        deviceName: req.body?.deviceName,
        devicePlatform: req.body?.devicePlatform,
        deviceModel: req.body?.deviceModel,
        appVersion: req.body?.appVersion,
      });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      authenticated: true,
      ...(clientTokenResult?.token ? { clientToken: clientTokenResult.token, client: clientTokenResult.client } : {}),
    });
  };

  const respondPasskeyError = (res, error) => {
    const statusCode = typeof error?.statusCode === 'number' ? error.statusCode : 400;
    res.status(statusCode).json({ error: error?.message || 'Passkey request failed' });
  };

  const handlePasskeyStatus = (req, res) => {
    try {
      res.json(passkeyController.getStatus(req));
    } catch (error) {
      respondPasskeyError(res, error);
    }
  };

  const handlePasskeyRegistrationOptions = async (req, res) => {
    try {
      const label = typeof req.body?.label === 'string' ? req.body.label : '';
      const options = await passkeyController.beginRegistration(req, { label });
      res.json(options);
    } catch (error) {
      respondPasskeyError(res, error);
    }
  };

  const handlePasskeyRegistrationVerify = async (req, res) => {
    try {
      const result = await passkeyController.finishRegistration(req.body);
      res.json(result);
    } catch (error) {
      respondPasskeyError(res, error);
    }
  };

  const handlePasskeyAuthenticationOptions = async (req, res) => {
    try {
      const options = await passkeyController.beginAuthentication(req);
      res.json(options);
    } catch (error) {
      respondPasskeyError(res, error);
    }
  };

  const handlePasskeyAuthenticationVerify = async (req, res) => {
    // Passkey verification is a login attempt path: gate it with the same
    // dual-bucket limiter as the password path so XFF rotation cannot
    // bypass it either.
    const rateLimitResult = await checkRateLimit(req);
    res.setHeader('X-RateLimit-Limit', rateLimitResult.limit);
    res.setHeader('X-RateLimit-Remaining', rateLimitResult.remaining);
    res.setHeader('X-RateLimit-Reset', rateLimitResult.reset);
    if (!rateLimitResult.allowed) {
      res.setHeader('Retry-After', rateLimitResult.retryAfter);
      res.status(429).json({
        error: 'Too many login attempts, please try again later',
        retryAfter: rateLimitResult.retryAfter
      });
      return;
    }
    try {
      await passkeyController.finishAuthentication(req.body);
      await clearRateLimit(req);
      const trustDevice = isTrustedDeviceRequest(req.body?.trustDevice);
      const ttlMs = resolveSessionTtlMs(trustDevice);
      await issueSession(req, res, { trustDevice });
      let clientTokenResult = null;
      if (req.body?.issueClientToken === true && typeof clientAuthController?.createClient === 'function') {
        clientTokenResult = await clientAuthController.createClient({
          label: req.body?.clientLabel,
          expiresAt: new Date(Date.now() + ttlMs).toISOString(),
          clientKind: req.body?.clientKind,
          dedupeKey: req.body?.dedupeKey,
          authMethod: 'passkey',
          deviceName: req.body?.deviceName,
          devicePlatform: req.body?.devicePlatform,
          deviceModel: req.body?.deviceModel,
          appVersion: req.body?.appVersion,
        });
      }
      res.json({
        authenticated: true,
        ...(clientTokenResult?.token ? { clientToken: clientTokenResult.token, client: clientTokenResult.client } : {}),
      });
    } catch (error) {
      await recordFailedAttempt(req);
      respondPasskeyError(res, error);
    }
  };

  const handlePasskeyList = (req, res) => {
    try {
      res.json({ passkeys: passkeyController.listPasskeys(req) });
    } catch (error) {
      respondPasskeyError(res, error);
    }
  };

  const handlePasskeyRevoke = (req, res) => {
    try {
      const result = passkeyController.revokePasskey(req, req.params?.id);
      res.json(result);
    } catch (error) {
      respondPasskeyError(res, error);
    }
  };

  const handleResetAuth = (req, res) => {
    try {
      // Env-secret topology cannot rotate: the signing key is the process
      // environment, not the persisted file, so global invalidation is
      // unavailable. Fail honestly without side effects — closing live
      // connections while leaving the secret (and every outstanding JWT/URL
      // token) valid would imply a sign-out that never happened.
      if (process.env.PICHAMBER_JWT_SECRET) {
        return res.status(400).json({ error: 'Global sign-out is unavailable while PICHAMBER_JWT_SECRET is set' });
      }
      // Global invalidation ends established live connections (SSE, terminal,
      // dictation) immediately; the rotated signing secret denies every
      // outstanding session JWT and URL token from here on. New cookies and
      // URL tokens are issued from the reread in-memory secret, so they are
      // bound to the new generation. Single-server topology: rotation is
      // in-process only (the pairing CLI never rotates the JWT secret), so
      // no cross-process poll is involved.
      liveRevocation?.revokeAllLive?.('signout-everywhere');
      const passkeyResult = passkeyController.clearAllPasskeys();
      rotateJwtSecret();
      clearSessionCookie(req, res);
      res.json({
        cleared: true,
        clearedPasskeys: passkeyResult.clearedCount,
        signedOutEverywhere: true,
      });
    } catch (error) {
      respondPasskeyError(res, error);
    }
  };

  const dispose = () => {
    loginRateLimiter.clear();
    if (rateLimitCleanupTimer) {
      clearInterval(rateLimitCleanupTimer);
      rateLimitCleanupTimer = null;
    }
    passkeyController.dispose();
  };

  return {
    enabled: true,
    requireAuth,
    requireSessionAuth,
    resolveAuthContext,
    handleSessionStatus,
    handleSessionCreate,
    handleUrlAuthToken,
    handlePasskeyStatus,
    handlePasskeyRegistrationOptions,
    handlePasskeyRegistrationVerify,
    handlePasskeyAuthenticationOptions,
    handlePasskeyAuthenticationVerify,
    handlePasskeyList,
    handlePasskeyRevoke,
    handleResetAuth,
    ensureSessionToken: async (req, _res) => {
      return resolveAuthenticatedSessionToken(req);
    },
    dispose,
  };
};
