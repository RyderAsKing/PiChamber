const WINDOW_MS = 5 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
// Socket bucket: 5x the per-client limit in the same window. One socket (one
// Tailscale forwarder, one NAT, one reverse proxy) legitimately multiplexes
// many clients, so it needs headroom, but the total guesses per socket per
// window stay bounded, which is what stops X-Forwarded-For rotation.
const SOCKET_MULTIPLIER = 5;

const withoutMappedPrefix = (ip) => (ip.startsWith('::ffff:') ? ip.slice('::ffff:'.length) : ip);

const clientIp = (req) => {
  const forwarded = req.headers['x-forwarded-for'];
  const ip = typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : req.ip || req.socket?.remoteAddress;
  return ip ? withoutMappedPrefix(ip) : null;
};

const inSeconds = (ms) => Math.ceil(ms / 1000);

/**
 * Counts failed sign-ins in two buckets: the address the client claims
 * (X-Forwarded-For, so clients behind one proxy are told apart) and the
 * socket's peer address, which cannot be made up. An attempt is refused when
 * either is used up.
 */
export const createAttemptLimiter = ({ maxAttempts, maxAttemptsWithoutIp, lockoutMs }) => {
  const records = new Map(); // key -> { count, lastAttempt, lockedUntil }
  let lastPrunedAt = Date.now();

  const clientBucket = (req) => {
    const ip = clientIp(req);
    return ip ? { key: `client:${ip}`, limit: maxAttempts } : { key: 'no-ip', limit: maxAttemptsWithoutIp };
  };
  const socketBucket = (req) => {
    const address = req.socket?.remoteAddress?.trim();
    return address
      ? { key: `socket:${withoutMappedPrefix(address)}`, limit: maxAttempts * SOCKET_MULTIPLIER }
      : { key: 'no-socket', limit: maxAttemptsWithoutIp };
  };

  const refused = (limit, lockedUntil, now) => ({
    allowed: false,
    limit,
    remaining: 0,
    reset: inSeconds(lockedUntil),
    retryAfter: inSeconds(lockedUntil - now),
  });

  const checkBucket = ({ key, limit }) => {
    const now = Date.now();
    const record = records.get(key);
    if (record?.lockedUntil > now) return refused(limit, record.lockedUntil, now);
    if (!record || now - record.lastAttempt > WINDOW_MS) {
      return { allowed: true, limit, remaining: limit, reset: inSeconds(now + WINDOW_MS) };
    }
    if (record.count >= limit) {
      const lockedUntil = now + lockoutMs;
      records.set(key, { count: record.count + 1, lastAttempt: now, lockedUntil });
      return refused(limit, lockedUntil, now);
    }
    return { allowed: true, limit, remaining: limit - record.count, reset: inSeconds(record.lastAttempt + WINDOW_MS) };
  };

  const prune = (now) => {
    if (now - lastPrunedAt < PRUNE_INTERVAL_MS) return;
    lastPrunedAt = now;
    for (const [key, record] of records) {
      if (now - record.lastAttempt > PRUNE_INTERVAL_MS) records.delete(key);
    }
  };

  /** `{ allowed, limit, remaining, reset, retryAfter? }`; `reset` is in epoch seconds, `retryAfter` in seconds. */
  const check = (req) => {
    const client = checkBucket(clientBucket(req));
    if (!client.allowed) return client;
    const socket = checkBucket(socketBucket(req));
    if (!socket.allowed) return socket;
    return {
      ...client,
      remaining: Math.min(client.remaining, socket.remaining),
      reset: Math.max(client.reset, socket.reset),
    };
  };

  const recordFailure = (req) => {
    const now = Date.now();
    prune(now);
    for (const { key } of [clientBucket(req), socketBucket(req)]) {
      const record = records.get(key);
      const current = record && now - record.lastAttempt <= WINDOW_MS;
      records.set(key, {
        count: current ? record.count + 1 : 1,
        lastAttempt: now,
        lockedUntil: current ? record.lockedUntil : null,
      });
    }
  };

  // Success clears only the per-client bucket. The socket bucket is shared
  // (Tailscale Serve/Funnel multiplexes every client onto loopback), so
  // clearing it here would let one legitimate login wipe out an attacker's
  // accumulated guesses. It decays via window/lockout expiry only.
  const recordSuccess = (req) => {
    records.delete(clientBucket(req).key);
  };

  return { check, recordFailure, recordSuccess };
};
