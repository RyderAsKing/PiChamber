import crypto from 'node:crypto';
import { isIP } from 'node:net';

import { createAttemptLimiter } from '../security/attempt-limiter.js';
import { buildCookie, isSecureRequest, readCookie } from '../security/cookies.js';

const TUNNEL_SESSION_COOKIE_NAME = 'oc_tunnel_session';

const CONNECT_ATTEMPT_LIMITS = { maxAttempts: 20, maxAttemptsWithoutIp: 5, lockoutMs: 10 * 60 * 1000 };

const nowTs = () => Date.now();

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

/** The host name of a Host header value, without its port. */
const hostNameOf = (value) => (typeof value === 'string' ? value.trim().toLowerCase().replace(/:\d+$/, '') || null : null);

const hostNameOfUrl = (url) => {
  try {
    return hostNameOf(new URL(url).host);
  } catch {
    return null;
  }
};

const isPrivateOrLoopbackIp = (value) => {
  const ip = String(value ?? '').trim().toLowerCase().replace(/^\[(.*)\]$/, '$1').split('%')[0].replace(/^::ffff:(?=\d+\.)/, '');
  if (ip.includes(':')) return ip === '::1' || /^(f[cd]|fe[89ab])/.test(ip);
  if (isIP(ip) !== 4) return false;
  const [first, second] = ip.split('.').map(Number);
  return first === 127
    || first === 10
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168)
    || (first === 169 && second === 254);
};

const isLocalHost = (host, req) => (
  (host === 'localhost' || host === 'host.docker.internal' || isPrivateOrLoopbackIp(host))
  && isPrivateOrLoopbackIp(req.socket?.remoteAddress)
);

const isUsable = (link) => Boolean(link) && !link.used && nowTs() < link.expiresAt;

// `getPublicUrl`: the configured public URL (PICHAMBER_PUBLIC_URL). Requests
// to its host come through the operator's own reverse proxy, so they classify
// like local ones (still behind the UI password) rather than as an unknown
// public host while a managed tunnel is active.
export const createTunnelAuth = ({ getPublicUrl = () => null } = {}) => {
  let active = null; // { tunnelId, host, mode, publicUrl }
  // The one connect link that can still sign a browser in: { tokenHash, sessionTtlMs, expiresAt, used }
  let bootstrap = null;

  const tunnelSessions = new Map();
  const attempts = createAttemptLimiter(CONNECT_ATTEMPT_LIMITS);

  const setTunnelSessionCookie = (req, res, sessionId, ttlMs) => {
    res.setHeader('Set-Cookie', buildCookie({
      name: TUNNEL_SESSION_COOKIE_NAME,
      value: sessionId,
      maxAge: ttlMs / 1000,
      secure: isSecureRequest(req),
    }));
  };

  const clearTunnelSessionCookie = (req, res) => setTunnelSessionCookie(req, res, '', 0);

  const classifyRequestScope = (req) => {
    const host = hostNameOf(req.hostname) || hostNameOf(req.headers.host);
    if (active?.host && host === active.host) return 'tunnel';
    if (host && host === hostNameOfUrl(getPublicUrl())) return 'local';
    if (isLocalHost(host, req)) {
      // WARNING: Tailscale Serve/Funnel traffic arrives from the loopback
      // socket with a forwarded Host, so it classifies as `local` here.
      // `local` scope must never relax authentication — it is transport
      // classification only, not a trust signal.
      return 'local';
    }

    return active ? 'unknown-public' : 'local';
  };

  const setActiveTunnel = ({ tunnelId, publicUrl, mode = null }) => {
    active = { tunnelId, host: hostNameOfUrl(publicUrl), mode, publicUrl: publicUrl || null };
  };

  /** Ends the tunnel's sessions and its unused connect link, and counts both. */
  const clearActiveTunnel = () => {
    const revokedAt = nowTs();
    const open = [...tunnelSessions.values()].filter((session) => session.tunnelId === active?.tunnelId && !session.revokedAt);
    for (const session of open) Object.assign(session, { revokedAt, revokedReason: 'tunnel-revoked' });
    const revokedBootstrapCount = active && bootstrap ? 1 : 0;
    active = null;
    bootstrap = null;
    return { revokedBootstrapCount, invalidatedSessionCount: open.length };
  };

  const issueBootstrapToken = ({ ttlMs, sessionTtlMs }) => {
    if (!active) throw new Error('Tunnel is not active');
    const token = crypto.randomBytes(32).toString('base64url');
    const expiresAt = nowTs() + ttlMs;
    bootstrap = { tokenHash: hashToken(token), sessionTtlMs, expiresAt, used: false };
    return { token, expiresAt };
  };

  const getBootstrapStatus = () => {
    const hasBootstrapToken = isUsable(bootstrap);
    return { hasBootstrapToken, bootstrapExpiresAt: hasBootstrapToken ? bootstrap.expiresAt : null };
  };

  const getTunnelSessionFromRequest = (req) => {
    const session = tunnelSessions.get(readCookie(req, TUNNEL_SESSION_COOKIE_NAME));
    if (!session || session.revokedAt || session.expiresAt <= nowTs() || session.tunnelId !== active?.tunnelId) return null;
    session.lastSeenAt = nowTs();
    return session;
  };

  const requireTunnelSession = (req, res, next) => {
    if (getTunnelSessionFromRequest(req)) return next();

    clearTunnelSessionCookie(req, res);
    res.status(401).json({
      error: 'Tunnel authentication required',
      locked: true,
      tunnelLocked: true,
    });
  };

  /** Why this token does not open the tunnel, or null when it does. */
  const refusalOf = (token) => {
    if (!active || !bootstrap) return 'inactive';
    if (!token || typeof token !== 'string') return 'missing-token';
    if (!isUsable(bootstrap)) return 'expired';
    return crypto.timingSafeEqual(Buffer.from(hashToken(token)), Buffer.from(bootstrap.tokenHash)) ? null : 'invalid-token';
  };

  const exchangeBootstrapToken = ({ req, res, token }) => {
    const { allowed, retryAfter } = attempts.check(req);
    if (!allowed) return { ok: false, reason: 'rate-limited', retryAfter };

    const reason = refusalOf(token);
    if (reason) {
      attempts.recordFailure(req);
      return { ok: false, reason };
    }
    bootstrap.used = true;
    attempts.recordSuccess(req);

    const sessionId = crypto.randomBytes(32).toString('base64url');
    const createdAt = nowTs();
    tunnelSessions.set(sessionId, {
      sessionId,
      tunnelId: active.tunnelId,
      mode: active.mode,
      publicUrl: active.publicUrl,
      createdAt,
      lastSeenAt: createdAt,
      expiresAt: createdAt + bootstrap.sessionTtlMs,
      revokedAt: null,
      revokedReason: null,
    });
    setTunnelSessionCookie(req, res, sessionId, bootstrap.sessionTtlMs);
    return { ok: true };
  };

  /** Every session since the server started, newest first. */
  const listTunnelSessions = () => [...tunnelSessions.values()]
    .map(({ revokedReason, ...session }) => {
      const expired = session.expiresAt <= nowTs();
      const isActive = !session.revokedAt && !expired && session.tunnelId === active?.tunnelId;
      return {
        ...session,
        status: isActive ? 'active' : 'inactive',
        inactiveReason: isActive ? null : revokedReason ?? (expired ? 'expired' : 'inactive'),
      };
    })
    .sort((a, b) => b.createdAt - a.createdAt);

  return {
    classifyRequestScope,
    setActiveTunnel,
    clearActiveTunnel,
    issueBootstrapToken,
    getBootstrapStatus,
    requireTunnelSession,
    getTunnelSessionFromRequest,
    exchangeBootstrapToken,
    listTunnelSessions,
    clearTunnelSessionCookie,
  };
};
