import { requestOrigin } from '../security/request-address.js';
import { PairingRedeemError } from './pairing.js';

const REDEEM_WINDOW_MS = 5 * 60 * 1000;
const REDEEM_MAX_ATTEMPTS = 10;

/** Counts redemption attempts per socket address and pairing. */
const createRedeemLimiter = () => {
  const attempts = new Map(); // key -> { count, endsAt }
  const keyOf = (req) => {
    const pairingId = typeof req.body?.pairingId === 'string' ? req.body.pairingId.trim().slice(0, 64) : '';
    // Not req.ip: Express takes that from X-Forwarded-For, which anyone can
    // set, and nothing has checked the caller before this limit.
    return `${req.socket.remoteAddress}:${pairingId}`;
  };
  return {
    /** Counts this attempt; `{ allowed, remaining, endsAt }`. */
    count(req) {
      const now = Date.now();
      for (const [key, { endsAt }] of attempts) {
        if (now >= endsAt) attempts.delete(key);
      }
      const key = keyOf(req);
      const entry = attempts.get(key) ?? { count: 0, endsAt: now + REDEEM_WINDOW_MS };
      const allowed = entry.count < REDEEM_MAX_ATTEMPTS;
      if (allowed) entry.count += 1;
      attempts.set(key, entry);
      return { allowed, remaining: REDEEM_MAX_ATTEMPTS - entry.count, endsAt: entry.endsAt };
    },
    clear: (req) => attempts.delete(keyOf(req)),
  };
};

// The desktop shell's local client is the trusted operator of this server: it
// manages devices just like a signed-in browser.
const isLocalDesktop = (client) => client?.clientKind === 'desktop-local';

// Trusted desktop clients, local or remote, may make pairing links. Mobile and
// other client kinds may not.
const pairingManagers = (client) => (
  isLocalDesktop(client) || client?.clientKind === 'desktop'
    ? null
    : { error: 'Client tokens cannot create pairing sessions' }
);

/**
 * Paired devices and pairing links. Registered before the `/api` gate: each
 * route checks the caller itself, and redeeming needs no sign-in.
 * `serverLabel` is the name a paired device shows for this server.
 */
export const registerClientAuthRoutes = (app, {
  uiAuthController, remoteClientAuthRuntime, clientPairingRuntime, liveRevocation, addresses, getServerId, serverLabel,
}) => {
  /**
   * A device-management route. A signed-in browser may always use it. `refuse`
   * gives the 403 body for a client token that may not, or null when it may;
   * without it any client token may. URL tokens never count: they are for
   * reading.
   */
  const managementRoute = (refuse, handler) => async (req, res) => {
    const context = await uiAuthController.resolveAuthContext(req, res, { allowUrlToken: false });
    // Answers the 401.
    if (!context) return uiAuthController.requireSessionAuth(req, res, () => handler(req, res, { type: 'session' }));
    if (context.type === 'client') {
      const refusal = refuse?.(context.client, context.clientId, req);
      if (refusal) return res.status(403).json(refusal);
    }
    await handler(req, res, context);
  };

  app.get('/api/client-auth/clients', managementRoute(null, async (_req, res, { type, client }) => {
    // Every client token but the local desktop's sees only its own record.
    const clients = type === 'client' && !isLocalDesktop(client)
      ? [client].filter(Boolean)
      : await remoteClientAuthRuntime.listClients();
    res.json({ clients });
  }));

  app.post('/api/client-auth/clients', managementRoute(
    (client) => (isLocalDesktop(client) ? null : { error: 'Client tokens cannot create remote clients' }),
    async (req, res) => {
      const { label, clientKind, dedupeKey } = req.body ?? {};
      const result = await remoteClientAuthRuntime.createClient({ label, clientKind, dedupeKey });
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json(result);
    },
  ));

  app.delete('/api/client-auth/clients/:id', managementRoute(
    (client, clientId, req) => (isLocalDesktop(client) || clientId === req.params.id
      ? null
      : { revoked: false, error: 'Client tokens can only revoke themselves' }),
    async (req, res) => {
      const result = await remoteClientAuthRuntime.revokeClient(req.params.id);
      if (!result.revoked) return res.status(404).json({ revoked: false, error: 'Client not found' });
      // The store refuses new connections from here on; this ends the open
      // ones, which can include the revoked device's own request.
      res.json({ ...result, closedConnections: liveRevocation.clientRevoked(result.client.id) });
    },
  ));

  app.delete('/api/client-auth/clients', managementRoute(
    (client) => (isLocalDesktop(client) ? null : { purged: 0, error: 'Client tokens cannot purge revoked devices' }),
    async (_req, res) => res.json(await remoteClientAuthRuntime.purgeRevokedClients()),
  ));

  app.post('/api/client-auth/pairing/sessions', managementRoute(pairingManagers, async (req, res, { clientId }) => {
    const { label, allowedClientKinds, serverUrl, includeDirect } = req.body ?? {};
    const result = await clientPairingRuntime.createPairingSession({ label, allowedClientKinds, createdByClientId: clientId });
    const candidates = includeDirect === false ? [] : addresses.forPairing(req, { serverUrl });
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({ ...result, server: { label: serverLabel, candidates } });
  }));

  // Links made whose device has not connected yet. Never with their secrets.
  app.get('/api/client-auth/pairing/sessions', managementRoute(pairingManagers, async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ pending: await clientPairingRuntime.listPendingSessions() });
  }));

  app.delete('/api/client-auth/pairing/sessions/:id', managementRoute(pairingManagers, async (req, res) => {
    const result = await clientPairingRuntime.cancelPairingSession(req.params.id);
    if (!result.cancelled) return res.status(404).json({ cancelled: false, error: 'Pairing session not found' });
    res.json(result);
  }));

  app.get('/api/client-auth/pairing/transports', managementRoute(pairingManagers, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(addresses.transports(req));
  }));

  // Where an already paired device can reach the server now. The candidates in
  // its pairing link are a snapshot: once DHCP moves this machine, its saved
  // LAN address is dead. `serverId` lets it check that this answer, and later
  // /health probes of the new addresses, come from the server it knows before
  // it sends its bearer token there.
  app.get('/api/client-auth/connection/candidates', managementRoute(null, async (req, res) => {
    const serverId = await getServerId().catch(() => undefined);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ label: serverLabel, serverId, candidates: addresses.forPairedDevice(req) });
  }));

  const redeemLimiter = createRedeemLimiter();
  app.post('/api/client-auth/pairing/redeem', async (req, res) => {
    const { allowed, remaining, endsAt } = redeemLimiter.count(req);
    res.setHeader('X-RateLimit-Limit', REDEEM_MAX_ATTEMPTS);
    res.setHeader('X-RateLimit-Remaining', remaining);
    res.setHeader('X-RateLimit-Reset', Math.ceil(endsAt / 1000));
    try {
      if (!allowed) {
        res.setHeader('Retry-After', Math.max(1, Math.ceil((endsAt - Date.now()) / 1000)));
        throw Object.assign(new PairingRedeemError(), { statusCode: 429 });
      }
      const { pairing, client, token } = await clientPairingRuntime.redeemPairingSession(req.body);
      redeemLimiter.clear(req);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ok: true,
        server: { label: serverLabel, url: requestOrigin(req), fingerprint: pairing.fingerprint },
        client,
        clientToken: token,
      });
    } catch (error) {
      if (!(error instanceof PairingRedeemError)) throw error;
      res.status(error.statusCode).json({ error: error.message });
    }
  });
};
