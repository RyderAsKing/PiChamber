import net from 'node:net';

import { readCookie } from '../security/cookies.js';

const parseLoopbackUrl = (rawUrl) => {
  if (typeof rawUrl !== 'string') {
    return null;
  }

  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return null;
  }

  const host = url.hostname;
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '0.0.0.0') {
    return null;
  }

  return url;
};

const hasPreviewProxyCredential = (req) => {
  let url;
  try {
    url = new URL(req.originalUrl || req.url, 'http://localhost');
  } catch {
    return false;
  }
  if (!url.pathname.startsWith('/api/preview/proxy/')) return false;
  return Boolean(url.searchParams.get('oc_preview_token')?.trim() || readCookie(req, 'oc_preview_token'));
};

/** What an optional source of information gives, or null when it fails. */
const optional = async (read) => {
  try {
    return await read() ?? null;
  } catch {
    return null;
  }
};

const allocateLoopbackPort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.on('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

/** Whether the request came in through a public tunnel link, which signs in its own way. */
const isTunnelRequest = (tunnelAuthController, req) => {
  const scope = tunnelAuthController.classifyRequestScope(req);
  return scope === 'tunnel' || scope === 'unknown-public';
};

export const registerServerStatusRoutes = (app, dependencies) => {
  const {
    process,
    pichamberVersion,
    runtimeName,
    // Server origin metadata, reported verbatim on /health and /api/version
    // so clients can adapt without probing. deploymentKind is 'docker' for
    // the container image and 'host' otherwise; serverPlatform is
    // process.platform ('linux', 'darwin', 'win32'); serverDistribution is
    // the Linux distribution id (e.g. 'debian', 'nixos') or null when
    // unknown or not Linux.
    deploymentKind = 'host',
    serverPlatform = 'unknown',
    serverDistribution = null,
    serverStartedAt,
    gracefulShutdown,
    getHealthSnapshot,
    // Port this PiChamber instance serves on.
    getServerPort = () => null,
    // Stable server identity (hash of the public signing key — not a secret).
    // Exposed on /health and /api/version so a client can verify that a
    // learned/probed address belongs to the expected server BEFORE sending its
    // bearer token there.
    getServerId = async () => null,
    tunnelAuthController,
    uiAuthController,
  } = dependencies;

  // The identity never changes while the process lives; resolve it once, and
  // never let a failure break health reporting.
  let cachedServerId = null;
  const resolveServerId = async () => {
    cachedServerId ??= await optional(getServerId);
    return cachedServerId;
  };

  const origin = {
    pichamberVersion,
    runtime: runtimeName,
    deploymentKind,
    serverPlatform,
    serverDistribution: serverDistribution || undefined,
  };

  const compatibility = {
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

  app.get('/health', async (_req, res) => {
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      ...origin,
      compatibility,
      serverId: await resolveServerId() ?? undefined,
      ...getHealthSnapshot(),
    });
  });

  app.get('/api/version', async (_req, res) => {
    res.json({
      status: 'ok',
      ...origin,
      startedAt: serverStartedAt,
      compatibility,
      serverId: await resolveServerId() ?? undefined,
    });
  });

  app.post('/api/system/shutdown', async (req, res, next) => {
    const shutDown = () => {
      res.json({ ok: true });
      gracefulShutdown({ exitProcess: true }).catch((error) => {
        console.error('Shutdown request failed:', error?.message || error);
      });
    };
    try {
      if (isTunnelRequest(tunnelAuthController, req)) {
        await tunnelAuthController.requireTunnelSession(req, res, shutDown);
      } else {
        await uiAuthController.requireAuth(req, res, shutDown);
      }
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/system/info', (_req, res) => {
    res.json({
      ...origin,
      pid: process.pid,
      startedAt: serverStartedAt,
      port: getServerPort(),
      tunnelUrl: null,
    });
  });

  // Allocates a best-effort free TCP port hint on 127.0.0.1.
  // Another process can still claim it before the preview server binds.
  app.get('/api/system/free-port', async (_req, res) => {
    try {
      res.json({ port: await allocateLoopbackPort() });
    } catch (error) {
      res.status(500).json({ error: error.message || 'Failed to allocate port' });
    }
  });
};

export const registerAuthAndAccessRoutes = (app, dependencies) => {
  const {
    express,
    tunnelAuthController,
    uiAuthController,
    remoteClientAuthRuntime,
    clientPairingRuntime,
    // Live-revocation coordinator: closes the revoked principal's tracked
    // live connections (SSE, terminal/dictation WebSocket) in this process
    // immediately after the store write commits. Cross-process convergence
    // is the coordinator's bounded poll, not this emitter.
    liveRevocation = null,
    // Returns the relay pairing candidate ({ type:'relay', relayUrl, serverId,
    // hostEncPubJwk, priority }) when the host relay is enabled, else null.
    // Injected lazily because the relay service is constructed after these routes.
    getRelayPairingCandidate = async () => null,
    // Re-evaluate the relay lifecycle after pairing/device changes.
    reconcileRelay = async () => {},
    // Returns { local, lan, relayAvailable } — the direct transport URLs the
    // server can actually be reached on (LAN derived from the server bind, not
    // the UI origin), for the create-device dialog.
    getPairingTransports = () => ({ local: null, lan: null, relayAvailable: true }),
    // Returns the active Tailscale pairing candidate
    // ({ type: 'tailscale', url, mode, priority }) when the mapping is live,
    // else null. Injected lazily because the service reconciles after listen.
    getTailscalePairingCandidate = () => null,
    // Returns ALL direct LAN URLs the server is currently reachable on (client-
    // reached address first, then interface scan) for the candidates-refresh
    // endpoint. Empty when the server is loopback-only.
    getDirectCandidateUrls = () => [],
    // Stable server identity for client-side verification of learned addresses.
    getServerId = async () => null,
    // Display name a paired device shows for THIS server (issuing machine's
    // hostname), distinct from the per-device pairing label typed by the operator.
    getServerLabel = () => 'PiChamber',
    // Operator-configured public URL (PICHAMBER_PUBLIC_URL / serve
    // --public-url): the address a reverse proxy publishes this server at.
    // Advertised ahead of every other direct URL. Null when unset.
    getPublicUrl = () => null,
    // Lazy read-only diagnostics collector for Settings → About.
    getDiagnostics = null,
  } = dependencies;
  const PAIRING_REDEEM_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
  const PAIRING_REDEEM_RATE_LIMIT_MAX_ATTEMPTS = 10;
  const pairingRedeemAttempts = new Map();

  /**
   * A device-management route. A signed-in browser may always use it; `refuse`
   * gives the 403 body for a client token that may not, or null when it may;
   * without it any client token may.
   * URL tokens never count: they are for reading.
   */
  const managementRoute = (refuse, handler) => async (req, res, next) => {
    try {
      const context = await uiAuthController.resolveAuthContext(req, res, { allowUrlToken: false });
      if (!context) {
        await uiAuthController.requireSessionAuth(req, res, () => handler(req, res, { type: 'session' }));
        return;
      }
      if (refuse && context.type === 'client') {
        const refusal = refuse(await clientRecordFromAuthContext(context), clientIdFromAuthContext(context), req);
        if (refusal) return void res.status(403).json(refusal);
      }
      await handler(req, res, context);
    } catch (error) {
      next(error);
    }
  };

  // The desktop shell's local client is the trusted operator of this server:
  // it manages devices just like a browser UI session.
  const isLocalDesktop = (client) => client?.clientKind === 'desktop-local';
  // Trusted desktop clients, local or remote, may create short-lived pairing
  // tickets. Mobile and other client kinds may not.
  const pairingManagers = (client) => (
    isLocalDesktop(client) || client?.clientKind === 'desktop'
      ? null
      : { error: 'Client tokens cannot create pairing sessions' }
  );

  const clientIdFromAuthContext = (context) => {
    const raw = context?.client?.id || context?.clientId;
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  };

  const clientRecordFromAuthContext = async (context) => {
    if (context?.client && typeof context.client === 'object') {
      return context.client;
    }
    const clientId = clientIdFromAuthContext(context);
    if (!clientId) return null;
    const clients = await remoteClientAuthRuntime.listClients();
    return clients.find((client) => client.id === clientId) || null;
  };

  /** A header a proxy may have appended to; the first value is the client's. */
  const forwarded = (req, name) => {
    const value = req.headers[name];
    return typeof value === 'string' ? value.split(',')[0].trim() : '';
  };

  const requestOrigin = (req) => {
    const protocol = forwarded(req, 'x-forwarded-proto') || (req.socket?.encrypted ? 'https' : 'http');
    // A reverse proxy that rewrites Host to its upstream (nginx without
    // `proxy_set_header Host $host`) still reports the public host, with any
    // non-default port, in X-Forwarded-Host. `trust proxy` is on, as for
    // X-Forwarded-Proto above.
    const host = forwarded(req, 'x-forwarded-host') || req.headers.host?.trim();
    return host ? `${protocol}://${host}` : null;
  };

  const pairingRedeemKey = (req) => {
    const pairingId = typeof req.body?.pairingId === 'string' ? req.body.pairingId.trim() : '';
    // Do not use req.ip here: Express rewrites it from X-Forwarded-For when
    // trust proxy is enabled, and redeem is unauthenticated before this limit.
    return `${req.socket?.remoteAddress || 'unknown'}:${pairingId || 'missing'}`;
  };

  /** Counts this attempt; `{ allowed, remaining, endsAt }`. */
  const countPairingRedeemAttempt = (req) => {
    const now = Date.now();
    for (const [key, { endsAt }] of pairingRedeemAttempts) {
      if (now >= endsAt) pairingRedeemAttempts.delete(key);
    }
    const key = pairingRedeemKey(req);
    const entry = pairingRedeemAttempts.get(key) ?? { count: 0, endsAt: now + PAIRING_REDEEM_RATE_LIMIT_WINDOW_MS };
    const allowed = entry.count < PAIRING_REDEEM_RATE_LIMIT_MAX_ATTEMPTS;
    if (allowed) entry.count += 1;
    pairingRedeemAttempts.set(key, entry);
    return { allowed, remaining: PAIRING_REDEEM_RATE_LIMIT_MAX_ATTEMPTS - entry.count, endsAt: entry.endsAt };
  };

  const normalizeCandidateUrl = (value) => {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
      const parsed = new URL(value.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      parsed.hash = '';
      parsed.search = '';
      return parsed.toString().replace(/\/+$/, '');
    } catch {
      return null;
    }
  };

  const directCandidateType = (url) => (url.startsWith('https://') ? 'tunnel' : 'lan');

  const isLoopbackOrigin = (origin) => {
    try {
      const hostname = new URL(origin).hostname.replace(/^\[|\]$/g, '').toLowerCase();
      return hostname === 'localhost'
        || hostname.endsWith('.localhost')
        || /^127\.\d+\.\d+\.\d+$/.test(hostname)
        || hostname === '::1'
        || hostname === '::ffff:7f00:1'
        || hostname === '0.0.0.0'
        || hostname === '::';
    } catch {
      return true;
    }
  };

  // The address this request reached the server at, when other devices can
  // use it too: a reverse-proxy host or a LAN address. Loopback origins are
  // excluded: the desktop shell and relay-tunnelled requests reach the server
  // over loopback, and that address means the phone itself.
  const reachableRequestOrigin = (req) => {
    const normalized = normalizeCandidateUrl(requestOrigin(req));
    if (!normalized) return null;
    const origin = new URL(normalized).origin;
    return isLoopbackOrigin(origin) ? null : origin;
  };

  const configuredPublicUrl = () => normalizeCandidateUrl(getPublicUrl());

  /** The live Tailscale candidate, or null; a failed status read must not break direct pairing. */
  const tailscalePairingCandidate = () => optional(getTailscalePairingCandidate);

  // Direct candidates, in the order a device should try them:
  //   1. the configured public URL;
  //   2. the address this request reached the server at, when not loopback
  //      (a UI opened through a reverse proxy pairs through that proxy);
  //   3. `preferredServerUrl`, the caller-supplied LAN URL (the desktop UI
  //      reaches its own server over loopback, so it passes the LAN URL);
  //   4. only when none of those exist, the request origin as before.
  // A live Tailscale mapping is advertised as a `tailscale` candidate between
  // the direct and relay candidates (priority 20): clients redeem over it
  // like any direct URL. Old clients drop the unknown type and use the rest.
  // A direct URL equal to the Tailscale URL is dropped in favour of it while
  // another direct URL remains.
  //
  // `includeRelay` is the per-link transport choice from the create-link dialog:
  //   true  → add the relay candidate, enabling the relay host on demand;
  //   false → direct only, never relay;
  //   undefined → legacy: advertise relay only if it is already enabled.
  // `includeDirect === false` produces a relay-only link (no direct candidate).
  const pairingServerCandidates = async (req, { preferredServerUrl, includeRelay, includeDirect = true } = {}) => {
    const candidates = [];
    if (includeDirect) {
      const tailscaleCandidate = await tailscalePairingCandidate();
      const tailscaleUrl = normalizeCandidateUrl(tailscaleCandidate?.url);
      const directUrls = [];
      const addDirect = (url) => {
        if (url && !directUrls.includes(url)) directUrls.push(url);
      };
      addDirect(configuredPublicUrl());
      addDirect(reachableRequestOrigin(req));
      addDirect(normalizeCandidateUrl(preferredServerUrl));
      if (directUrls.length === 0) addDirect(normalizeCandidateUrl(requestOrigin(req)));
      // Leave a URL equal to the Tailscale URL to the `tailscale` candidate,
      // unless it is the only direct URL: clients older than that type drop
      // it and would be left with no direct route.
      const otherDirectUrls = directUrls.filter((url) => url !== tailscaleUrl);
      for (const url of (otherDirectUrls.length > 0 ? otherDirectUrls : directUrls)) {
        candidates.push({ type: directCandidateType(url), url, priority: 10 });
      }
      if (tailscaleCandidate) candidates.push(tailscaleCandidate);
    }
    // The client races candidates and falls back to relay only if the direct URL
    // is unreachable (relay carries a higher priority number).
    if (includeRelay !== false) {
      const relayCandidate = await optional(() => getRelayPairingCandidate({ ensureEnabled: includeRelay === true }));
      if (relayCandidate) candidates.push(relayCandidate);
    }
    return candidates;
  };

  const requireApiAuth = async (req, res, next) => {
    // Preview proxy requests carry a target-scoped capability token that the
    // preview proxy validates against the registered target id/TTL. Let those
    // requests reach that stricter check instead of failing the global UI auth
    // gate when the short-lived browser URL auth token expires.
    if (hasPreviewProxyCredential(req)) {
      return next();
    }

    if (isTunnelRequest(tunnelAuthController, req)) {
      return tunnelAuthController.requireTunnelSession(req, res, next);
    }
    return uiAuthController.requireAuth(req, res, next);
  };

  app.get('/auth/session', async (req, res) => {
    if (isTunnelRequest(tunnelAuthController, req)) {
      if (tunnelAuthController.getTunnelSessionFromRequest(req)) {
        return res.json({ authenticated: true, scope: 'tunnel' });
      }
      tunnelAuthController.clearTunnelSessionCookie(req, res);
      return res.status(401).json({ authenticated: false, locked: true, tunnelLocked: true });
    }

    try {
      await uiAuthController.handleSessionStatus(req, res);
    } catch {
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.post('/auth/url-token', async (req, res, next) => {
    try {
      await uiAuthController.handleUrlAuthToken(req, res);
    } catch (error) {
      next(error);
    }
  });

  app.get('/auth/passkey/status', (req, res) => {
    if (isTunnelRequest(tunnelAuthController, req)) {
      return res.json({ enabled: false, hasPasskeys: false, passkeyCount: 0, rpID: null, tunnelLocked: true });
    }
    return uiAuthController.handlePasskeyStatus(req, res);
  });

  // Signing in and managing sign-in never work through a tunnel link, which
  // has a session of its own.
  const localOnly = (feature, handler) => async (req, res, next) => {
    if (isTunnelRequest(tunnelAuthController, req)) {
      return res.status(403).json({ error: `${feature} is disabled for tunnel scope`, tunnelLocked: true });
    }
    try {
      await handler(req, res);
    } catch (error) {
      next(error);
    }
  };
  const withSession = (handler) => (req, res) => (
    uiAuthController.requireSessionAuth(req, res, () => handler(req, res))
  );

  const auth = uiAuthController;
  app.post('/auth/session', localOnly('Password login', auth.handleSessionCreate));
  app.post('/auth/passkey/authenticate/options', localOnly('Passkey login', auth.handlePasskeyAuthenticationOptions));
  app.post('/auth/passkey/authenticate/verify', localOnly('Passkey login', auth.handlePasskeyAuthenticationVerify));
  app.post('/auth/passkey/register/options', localOnly('Passkey setup', withSession(auth.handlePasskeyRegistrationOptions)));
  app.post('/auth/passkey/register/verify', localOnly('Passkey setup', withSession(auth.handlePasskeyRegistrationVerify)));
  app.get('/api/passkeys', localOnly('Passkey management', withSession(auth.handlePasskeyList)));
  app.delete('/api/passkeys/:id', localOnly('Passkey management', withSession(auth.handlePasskeyRevoke)));
  app.post('/api/auth/reset', localOnly('Global sign-out', withSession(auth.handleResetAuth)));

  app.get('/api/client-auth/clients', managementRoute(null, async (_req, res, context) => {
    // Every client token but the local desktop's sees only its own record.
    if (context.type === 'client') {
      const client = await clientRecordFromAuthContext(context);
      if (!isLocalDesktop(client)) return res.json({ clients: client ? [client] : [] });
    }
    res.json({ clients: await remoteClientAuthRuntime.listClients() });
  }));

  app.post('/api/client-auth/clients', express.json({ limit: '64kb' }), managementRoute(
    (client) => (isLocalDesktop(client) ? null : { error: 'Client tokens cannot create remote clients' }),
    async (req, res) => {
      const result = await remoteClientAuthRuntime.createClient({
        label: req.body?.label,
        clientKind: req.body?.clientKind,
        dedupeKey: req.body?.dedupeKey,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json(result);
    },
  ));

  app.delete('/api/client-auth/clients/:id', managementRoute(
    (client, clientId, req) => (isLocalDesktop(client) || (clientId && clientId === req.params.id)
      ? null
      : { revoked: false, error: 'Client tokens can only revoke themselves' }),
    async (req, res) => {
      const result = await remoteClientAuthRuntime.revokeClient(req.params.id);
      if (!result.revoked) {
        return res.status(404).json({ revoked: false, error: 'Client not found' });
      }
      // Close the revoked principal's live connections now that the store
      // marks them revoked; new bearer/URL-token establishment is denied by
      // the credential checks. The revoked device's own request may be the
      // one being closed — the count reports what was torn down.
      const closedConnections = liveRevocation?.clientRevoked(result.client.id) ?? 0;
      void reconcileRelay();
      res.json({ ...result, closedConnections });
    },
  ));

  app.delete('/api/client-auth/clients', managementRoute(
    (client) => (isLocalDesktop(client) ? null : { purged: 0, error: 'Client tokens cannot purge revoked devices' }),
    async (_req, res) => {
      const result = await remoteClientAuthRuntime.purgeRevokedClients();
      void reconcileRelay();
      res.json(result);
    },
  ));

  app.post('/api/client-auth/pairing/sessions', express.json({ limit: '64kb' }), managementRoute(pairingManagers, async (req, res, authContext) => {
    const candidates = await pairingServerCandidates(req, {
      preferredServerUrl: req.body?.serverUrl,
      includeRelay: typeof req.body?.includeRelay === 'boolean' ? req.body.includeRelay : undefined,
      includeDirect: req.body?.includeDirect !== false,
    });
    const usesRelay = candidates.some((candidate) => candidate.type === 'relay');
    const result = await clientPairingRuntime.createPairingSession({
      label: req.body?.label,
      allowedClientKinds: req.body?.allowedClientKinds,
      createdByClientId: clientIdFromAuthContext(authContext),
      usesRelay,
    });
    void reconcileRelay();
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({
      ...result,
      server: { label: getServerLabel(), candidates },
    });
  }));

  // Current reachable transports for an ALREADY-PAIRED device. Pairing-payload
  // candidates are a snapshot: when DHCP hands this machine a new address, the
  // device's saved LAN candidate goes stale and it is stuck on the relay forever.
  // A client that connected over any live transport calls this to learn the
  // server's present LAN URLs (plus the relay candidate when enabled, plus the
  // live Tailscale candidate when active) and update
  // its saved candidate set. `serverId` lets the client bind the response — and
  // later /health probes of the learned addresses — to this server's identity
  // before trusting them with its bearer token.
  // Auth: UI session or client bearer; never the short-lived URL token.
  app.get('/api/client-auth/connection/candidates', managementRoute(null, async (req, res) => {
    const candidates = [];
    // The configured public URL leads, so a device behind a reverse proxy
    // keeps it instead of learning only interface addresses.
    const publicUrl = configuredPublicUrl();
    if (publicUrl) candidates.push({ type: directCandidateType(publicUrl), url: publicUrl, priority: 10 });
    const tailscaleCandidate = await tailscalePairingCandidate();
    // The address this device reached the server at, as pairing links lead
    // with it: behind a plain-http proxy or a Docker port mapping it is the
    // only direct address that works, and the device must not trade it for
    // interface addresses. The Tailscale URL stays the tailscale entry.
    const requestUrl = reachableRequestOrigin(req);
    const tailscaleUrl = normalizeCandidateUrl(tailscaleCandidate?.url);
    if (requestUrl && requestUrl !== publicUrl && requestUrl !== tailscaleUrl) {
      candidates.push({ type: directCandidateType(requestUrl), url: requestUrl, priority: 10 });
    }
    for (const url of await optional(getDirectCandidateUrls) ?? []) {
      const normalized = normalizeCandidateUrl(url);
      if (normalized && normalized !== publicUrl && normalized !== requestUrl) {
        candidates.push({ type: 'lan', url: normalized, priority: 10 });
      }
    }
    if (tailscaleCandidate) candidates.push(tailscaleCandidate);
    const relayCandidate = await optional(() => getRelayPairingCandidate({ ensureEnabled: false }));
    if (relayCandidate) candidates.push(relayCandidate);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ label: getServerLabel(), serverId: await optional(getServerId) ?? undefined, candidates });
  }));

  // Direct transports the server can be reached on (for the create-device dialog).
  app.get('/api/client-auth/pairing/transports', managementRoute(pairingManagers, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    // `publicUrl`: the configured public URL. `requestUrl`: the
    // non-loopback address this request arrived at, which pairing links
    // also lead with; the dialog counts either as a reachable route.
    res.json({
      ...getPairingTransports(req),
      publicUrl: configuredPublicUrl(),
      requestUrl: reachableRequestOrigin(req),
    });
  }));

  // Pending pairing sessions (link created, device not yet connected) for the
  // "pending devices" list. Secrets are never included.
  app.get('/api/client-auth/pairing/sessions', managementRoute(pairingManagers, async (req, res) => {
    const pending = await clientPairingRuntime.listPendingSessions();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ pending });
  }));

  app.delete('/api/client-auth/pairing/sessions/:id', managementRoute(pairingManagers, async (req, res) => {
    const result = await clientPairingRuntime.cancelPairingSession(req.params?.id);
    if (!result.cancelled) {
      return res.status(404).json({ cancelled: false, error: 'Pairing session not found' });
    }
    void reconcileRelay();
    res.json(result);
  }));

  app.post('/api/client-auth/pairing/redeem', express.json({ limit: '64kb' }), async (req, res, next) => {
    try {
      const { allowed, remaining, endsAt } = countPairingRedeemAttempt(req);
      res.setHeader('X-RateLimit-Limit', PAIRING_REDEEM_RATE_LIMIT_MAX_ATTEMPTS);
      res.setHeader('X-RateLimit-Remaining', remaining);
      res.setHeader('X-RateLimit-Reset', Math.ceil(endsAt / 1000));
      if (!allowed) {
        res.setHeader('Retry-After', Math.max(1, Math.ceil((endsAt - Date.now()) / 1000)));
        return res.status(429).json({ error: 'Invalid or expired pairing session' });
      }
      const result = await clientPairingRuntime.redeemPairingSession({
        pairingId: req.body?.pairingId,
        secret: req.body?.secret,
        clientLabel: req.body?.clientLabel,
        clientKind: req.body?.clientKind,
        deviceName: req.body?.deviceName,
        devicePlatform: req.body?.devicePlatform,
        deviceModel: req.body?.deviceModel,
        appVersion: req.body?.appVersion,
        dedupeKey: req.body?.dedupeKey,
      });
      pairingRedeemAttempts.delete(pairingRedeemKey(req));
      // The session became a device: relay demand may have moved from the pending
      // session to the paired device (or a non-relay redeem may drop it).
      void reconcileRelay();
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ok: true,
        server: {
          label: getServerLabel(),
          url: requestOrigin(req),
          fingerprint: result.pairing?.fingerprint || null,
        },
        client: result.client,
        clientToken: result.token,
      });
    } catch (error) {
      if (error?.message === 'Invalid or expired pairing session') {
        return res.status(error.statusCode ?? 400).json({ error: error.message });
      }
      next(error);
    }
  });

  app.get('/connect', async (req, res) => {
    try {
      const token = typeof req.query?.t === 'string' ? req.query.t : '';
      const exchange = tunnelAuthController.exchangeBootstrapToken({ req, res, token });

      res.setHeader('Cache-Control', 'no-store');

      if (!exchange.ok) {
        if (exchange.reason === 'rate-limited') {
          res.setHeader('Retry-After', String(exchange.retryAfter || 60));
          return res.status(429).type('text/plain').send('Too many attempts. Please try again later.');
        }
        return res.status(401).type('text/plain').send('Connection link is invalid or expired.');
      }

      return res.redirect(302, '/');
    } catch {
      return res.status(500).type('text/plain').send('Failed to process connect request.');
    }
  });

  app.post('/api/system/probe-url', express.json({ limit: '16kb' }), async (req, res, next) => {
    try {
      await requireApiAuth(req, res, async () => {
        const url = parseLoopbackUrl(req.body?.url);
        if (!url) {
          return res.status(400).json({ ok: false, error: 'Invalid loopback URL' });
        }

        try {
          const response = await fetch(url.toString(), {
            method: 'GET',
            redirect: 'manual',
            signal: AbortSignal.timeout(1500),
          });
          return res.json({ ok: response.status >= 200 && response.status < 600, status: response.status });
        } catch (error) {
          return res.json({ ok: false, error: error?.message || 'Probe failed' });
        }
      });
    } catch (error) {
      next(error);
    }
  });

  app.use('/api', async (req, res, next) => {
    try {
      await requireApiAuth(req, res, next);
    } catch (err) {
      next(err);
    }
  });

  // Addresses Settings → About lists for this server: the configured public
  // URL, and the address this request reached it at (from X-Forwarded-Host or
  // Host, so a reverse proxy or a Docker port mapping shows the address the
  // client used, not the container's own port). Registered after the /api gate
  // because /api/system/info is unauthenticated and the public URL is the
  // operator's to share.
  app.get('/api/system/addresses', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const normalized = normalizeCandidateUrl(requestOrigin(req));
    res.json({
      publicUrl: configuredPublicUrl(),
      requestUrl: normalized ? new URL(normalized).origin : null,
    });
  });

  // Read-only, redacted runtime/tool/platform diagnostics for Settings → About.
  // Registered after the /api auth gate and coalesced so overlapping requests
  // share one bounded batch of host probes.
  let inflightDiagnostics = null;
  app.get('/api/system/diagnostics', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (typeof getDiagnostics !== 'function') {
      res.status(503).json({ error: 'Diagnostics unavailable' });
      return;
    }
    try {
      if (!inflightDiagnostics) {
        const pending = Promise.resolve()
          .then(() => getDiagnostics())
          .finally(() => {
            if (inflightDiagnostics === pending) inflightDiagnostics = null;
          });
        inflightDiagnostics = pending;
      }
      res.json(await inflightDiagnostics);
    } catch {
      res.status(500).json({ error: 'Failed to collect diagnostics' });
    }
  });
};

export const registerCommonRequestMiddleware = (app, dependencies) => {
  const { express, verboseRequestLogs = false } = dependencies;

  // Workspace, settings, Git and Pi adapters all accept JSON bodies. Routes
  // still enforce their own narrower payload limits.
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));

  if (verboseRequestLogs) {
    app.use((req, _res, next) => {
      console.log(`${new Date().toISOString()} - ${req.method} ${req.path}`);
      next();
    });
  }
};
