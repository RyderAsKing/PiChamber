import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createPrincipalTracker } from '../client-auth/principal-tracker.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-ui-auth-test-'));
process.env.PICHAMBER_DATA_DIR = dataDir;

afterAll(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const loadCreateUiAuth = async () => {
  const module = await import('./ui-auth.js');
  return module.createUiAuth;
};

const createResponse = () => {
  let statusCode = 200;
  let body = null;
  const headers = new Map();
  return {
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
    setHeader(name, value) {
      headers.set(name.toLowerCase(), value);
      return this;
    },
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
    getHeader(name) {
      return headers.get(name.toLowerCase());
    },
  };
};

describe('ui auth client credential seam', () => {
  it('accepts bearer client credentials when UI password auth is enabled', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const auth = createUiAuth({
      password: 'secret',
      clientAuthController: {
        authenticateBearerToken: async (token) => token === 'client-token' ? { ok: true, clientId: 'device-1' } : null,
      },
    });

    const req = { method: 'GET', headers: { authorization: 'Bearer client-token' } };
    const res = createResponse();
    let called = false;

    await auth.requireAuth(req, res, () => {
      called = true;
    });

    expect(called).toBe(true);
    expect(await auth.ensureSessionToken(req, res)).toBe('client:device-1');
    expect(await auth.resolveAuthContext(req, res, { allowUrlToken: false })).toMatchObject({
      type: 'client',
      clientId: 'device-1',
      token: 'client:device-1',
    });
  });

  it('does not accept bearer client credentials for UI-session-only auth', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const auth = createUiAuth({
      password: 'secret',
      clientAuthController: {
        authenticateBearerToken: async (token) => token === 'client-token' ? { ok: true, clientId: 'device-1' } : null,
      },
    });

    const clientReq = { method: 'GET', path: '/api/client-auth/clients', headers: { authorization: 'Bearer client-token' } };
    const clientRes = createResponse();
    let clientCalled = false;
    await auth.requireSessionAuth(clientReq, clientRes, () => {
      clientCalled = true;
    });
    expect(clientCalled).toBe(false);
    expect(clientRes.statusCode).toBe(401);

    const loginReq = { method: 'POST', headers: {}, body: { password: 'secret' } };
    const loginRes = createResponse();
    await auth.handleSessionCreate(loginReq, loginRes);
    const sessionCookie = String(loginRes.getHeader('set-cookie') || '').split(';', 1)[0];
    expect(sessionCookie.startsWith('oc_ui_session=')).toBe(true);

    const sessionReq = { method: 'GET', path: '/api/client-auth/clients', headers: { cookie: sessionCookie } };
    const sessionRes = createResponse();
    let sessionCalled = false;
    await auth.requireSessionAuth(sessionReq, sessionRes, () => {
      sessionCalled = true;
    });
    expect(sessionCalled).toBe(true);
  });

  it('can require bearer client credentials when UI password is disabled', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const auth = createUiAuth({
      requireClientAuth: true,
      clientAuthController: {
        authenticateBearerToken: async (token) => token === 'client-token' ? { ok: true, sessionToken: 'remote-session' } : null,
      },
    });

    const allowedReq = { method: 'GET', headers: { authorization: 'Bearer client-token' } };
    const allowedRes = createResponse();
    let called = false;
    await auth.requireAuth(allowedReq, allowedRes, () => {
      called = true;
    });
    expect(called).toBe(true);
    expect(await auth.ensureSessionToken(allowedReq, allowedRes)).toBe('client:remote-session');

    const deniedReq = { method: 'GET', headers: {} };
    const deniedRes = createResponse();
    await auth.requireAuth(deniedReq, deniedRes, () => {});
    expect(deniedRes.statusCode).toBe(401);
    expect(deniedRes.body).toEqual({ error: 'Client authentication required', locked: true, clientAuthRequired: true });
  });

  it('reports authenticated client session status with bearer credentials', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const auth = createUiAuth({
      password: 'secret',
      clientAuthController: {
        authenticateBearerToken: async (token) => token === 'client-token' ? { ok: true, clientId: 'device-1' } : null,
      },
    });
    const req = { method: 'GET', headers: { authorization: 'Bearer client-token' } };
    const res = createResponse();

    await auth.handleSessionStatus(req, res);

    expect(res.body).toEqual({ authenticated: true, scope: 'client' });
  });

  it('exchanges bearer credentials for short-lived URL auth tokens', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const auth = createUiAuth({
      password: 'secret',
      clientAuthController: {
        authenticateBearerToken: async (token) => token === 'client-token' ? { ok: true, clientId: 'device-1' } : null,
      },
    });

    const oldQueryReq = { method: 'GET', path: '/api/config/settings', url: '/api/config/settings?oc_client_token=client-token', headers: { accept: 'application/json' } };
    const oldQueryRes = createResponse();
    let oldQueryCalled = false;
    await auth.requireAuth(oldQueryReq, oldQueryRes, () => {
      oldQueryCalled = true;
    });
    expect(oldQueryCalled).toBe(false);
    expect(oldQueryRes.statusCode).toBe(401);

    const mintReq = { method: 'POST', path: '/auth/url-token', headers: { authorization: 'Bearer client-token', accept: 'application/json' } };
    const mintRes = createResponse();
    await auth.handleUrlAuthToken(mintReq, mintRes);
    expect(typeof mintRes.body.token).toBe('string');
    expect(mintRes.body.token.startsWith('oc_url_')).toBe(true);
    expect(mintRes.body.expiresAt).toBeGreaterThan(Date.now());
    expect(mintRes.getHeader('cache-control')).toBe('no-store');

    const urlToken = mintRes.body.token;
    const urlReq = { method: 'GET', path: '/api/pi/events', url: `/api/pi/events?oc_url_token=${encodeURIComponent(urlToken)}`, headers: {} };
    const urlRes = createResponse();
    let urlCalled = false;
    await auth.requireAuth(urlReq, urlRes, () => {
      urlCalled = true;
    });
    expect(urlCalled).toBe(true);
    expect(await auth.ensureSessionToken(urlReq, urlRes)).toBe('client:device-1');
    expect(await auth.resolveAuthContext(urlReq, urlRes, { allowUrlToken: false })).toBe(null);

    const terminalWsReq = {
      method: 'GET',
      path: '/api/terminal/ws',
      url: `/api/terminal/ws?oc_url_token=${encodeURIComponent(urlToken)}`,
      headers: { connection: 'Upgrade', upgrade: 'websocket' },
    };
    const terminalWsRes = createResponse();
    expect(await auth.ensureSessionToken(terminalWsReq, terminalWsRes)).toBe('client:device-1');

    const sttWsReq = {
      method: 'GET',
      path: '/api/stt/ws',
      url: `/api/stt/ws?oc_url_token=${encodeURIComponent(urlToken)}`,
      headers: { connection: 'Upgrade', upgrade: 'websocket' },
    };
    expect(await auth.ensureSessionToken(sttWsReq, createResponse())).toBe('client:device-1');

    const serverBrowserWsReq = {
      method: 'GET',
      path: '/api/server-browser/ws',
      url: `/api/server-browser/ws?tab=t&oc_url_token=${encodeURIComponent(urlToken)}`,
      headers: { connection: 'Upgrade', upgrade: 'websocket' },
    };
    expect(await auth.ensureSessionToken(serverBrowserWsReq, createResponse())).toBe('client:device-1');

    const arbitraryWsReq = {
      method: 'GET',
      path: '/api/not-allowed/ws',
      url: `/api/not-allowed/ws?oc_url_token=${encodeURIComponent(urlToken)}`,
      headers: { connection: 'Upgrade', upgrade: 'websocket' },
    };
    expect(await auth.ensureSessionToken(arbitraryWsReq, createResponse())).toBe(null);

    const arbitraryGetReq = { method: 'GET', path: '/api/config/settings', url: `/api/config/settings?oc_url_token=${encodeURIComponent(urlToken)}`, headers: { accept: 'application/json' } };
    const arbitraryGetRes = createResponse();
    let arbitraryGetCalled = false;
    await auth.requireAuth(arbitraryGetReq, arbitraryGetRes, () => {
      arbitraryGetCalled = true;
    });
    expect(arbitraryGetCalled).toBe(false);
    expect(arbitraryGetRes.statusCode).toBe(401);

    // The Files viewer hands raw-file URLs to <img>/<iframe>, which cannot
    // send the bearer header (the mobile app has no session cookie either).
    const assetReq = { method: 'GET', path: '/api/fs/raw', url: `/api/fs/raw?path=%2Ftmp%2Freport.pdf&oc_url_token=${encodeURIComponent(urlToken)}`, headers: {} };
    const assetRes = createResponse();
    let assetCalled = false;
    await auth.requireAuth(assetReq, assetRes, () => {
      assetCalled = true;
    });
    expect(assetCalled).toBe(true);

    // Served HTML runs scripts that could read the token from their own URL.
    for (const path of ['/api/fs/serve/tmp/site/index.html', '/api/fs/raw-other']) {
      const deniedReq = { method: 'GET', path, url: `${path}?oc_url_token=${encodeURIComponent(urlToken)}`, headers: {} };
      const deniedRes = createResponse();
      let deniedCalled = false;
      await auth.requireAuth(deniedReq, deniedRes, () => {
        deniedCalled = true;
      });
      expect(deniedCalled).toBe(false);
      expect(deniedRes.statusCode).toBe(401);
    }

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const writeReq = { method, path: '/api/fs/raw', url: `/api/fs/raw?path=%2Ftmp%2Fimage.png&oc_url_token=${encodeURIComponent(urlToken)}`, headers: { accept: 'application/json' } };
      const writeRes = createResponse();
      let writeCalled = false;
      await auth.requireAuth(writeReq, writeRes, () => {
        writeCalled = true;
      });
      expect(writeCalled).toBe(false);
      expect(writeRes.statusCode).toBe(401);
    }
  });

  it('keeps terminal and dictation URL tokens valid across a server restart', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const clientAuthController = {
      authenticateBearerToken: async (token) => token === 'client-token' ? { ok: true, clientId: 'device-1' } : null,
    };
    const beforeRestart = createUiAuth({ password: 'secret', clientAuthController });
    const mintRes = createResponse();
    await beforeRestart.handleUrlAuthToken({
      method: 'POST',
      path: '/auth/url-token',
      headers: { authorization: 'Bearer client-token', accept: 'application/json' },
    }, mintRes);
    beforeRestart.dispose();

    const afterRestart = createUiAuth({ password: 'secret', clientAuthController });
    for (const path of ['/api/terminal/ws', '/api/stt/ws', '/api/lsp/ws']) {
      const websocketReq = {
        method: 'GET',
        path,
        url: `${path}?oc_url_token=${encodeURIComponent(mintRes.body.token)}`,
        headers: { connection: 'Upgrade', upgrade: 'websocket' },
      };
      expect(await afterRestart.ensureSessionToken(websocketReq, createResponse())).toBe('client:device-1');
    }
    afterRestart.dispose();
  });

  it('issues desktop client tokens with the UI session expiry', async () => {
    const createUiAuth = await loadCreateUiAuth();
    let createClientInput = null;
    const auth = createUiAuth({
      password: 'secret',
      sessionTtlMs: 123_000,
      clientAuthController: {
        createClient: async (input) => {
          createClientInput = input;
          return {
            token: 'client-token',
            client: {
              id: 'device-1',
              label: input.label,
              createdAt: new Date().toISOString(),
              lastUsedAt: null,
              revokedAt: null,
              expiresAt: input.expiresAt,
            },
          };
        },
      },
    });

    const before = Date.now();
    const req = {
      method: 'POST',
      headers: {},
      body: {
        password: 'secret',
        issueClientToken: true,
        clientLabel: 'PiChamber Desktop',
      },
    };
    const res = createResponse();

    await auth.handleSessionCreate(req, res);

    expect(res.body.clientToken).toBe('client-token');
    expect(createClientInput.label).toBe('PiChamber Desktop');
    const expiresAt = Date.parse(createClientInput.expiresAt);
    expect(expiresAt).toBeGreaterThanOrEqual(before + 122_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 124_000);
  });
});

describe('ui auth live revocation', () => {
  const createRealClientAuth = async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-ui-auth-revoke-'));
    const remoteClientAuthRuntime = (await import('../client-auth/remote-clients.js')).createRemoteClientAuthRuntime({
      fsPromises: fs.promises,
      path,
      crypto,
      storePath: path.join(dir, 'remote-clients.json'),
    });
    return { dir, remoteClientAuthRuntime };
  };

  const createEventStreamResponse = () => {
    const res = createResponse();
    res.destroyed = false;
    res.writableEnded = false;
    res.destroyCalls = 0;
    res.destroy = () => {
      res.destroyCalls += 1;
      res.destroyed = true;
    };
    return res;
  };

  const eventStreamReq = (headers = {}) => ({
    method: 'GET',
    path: '/api/pi/events',
    url: '/api/pi/events',
    headers,
  });

  it('denies an already-minted URL token at establishment after revocation (mint/open race)', async () => {
    const { dir, remoteClientAuthRuntime } = await createRealClientAuth();
    try {
      const created = await remoteClientAuthRuntime.createClient({ label: 'Phone' });
      const createUiAuth = await loadCreateUiAuth();
      const auth = createUiAuth({
        password: 'secret',
        clientAuthController: remoteClientAuthRuntime,
      });

      const mintRes = createResponse();
      await auth.handleUrlAuthToken({
        method: 'POST',
        path: '/auth/url-token',
        headers: { authorization: `Bearer ${created.token}`, accept: 'application/json' },
      }, mintRes);
      const urlToken = mintRes.body.token;
      expect(urlToken.startsWith('oc_url_')).toBe(true);

      // Establishment still works before revocation.
      const wsPath = '/api/terminal/ws';
      const beforeRevoke = {
        method: 'GET',
        path: wsPath,
        url: `${wsPath}?oc_url_token=${encodeURIComponent(urlToken)}`,
        headers: { connection: 'Upgrade', upgrade: 'websocket' },
      };
      expect(await auth.ensureSessionToken(beforeRevoke, createResponse())).toBe(`client:${created.client.id}`);

      // Revoke, then try to open with the token minted moments earlier.
      await remoteClientAuthRuntime.revokeClient(created.client.id);
      for (const path of ['/api/terminal/ws', '/api/stt/ws', '/api/server-browser/ws', '/api/lsp/ws']) {
        const openReq = {
          method: 'GET',
          path,
          url: `${path}?oc_url_token=${encodeURIComponent(urlToken)}`,
          headers: { connection: 'Upgrade', upgrade: 'websocket' },
        };
        expect(await auth.ensureSessionToken(openReq, createResponse())).toBe(null);
      }
      const sseReq = {
        method: 'GET',
        path: '/api/pi/events',
        url: `/api/pi/events?oc_url_token=${encodeURIComponent(urlToken)}`,
        headers: {},
      };
      const sseRes = createResponse();
      let opened = false;
      await auth.requireAuth(sseReq, sseRes, () => { opened = true; });
      expect(opened).toBe(false);
      expect(sseRes.statusCode).toBe(401);
      auth.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tracks authenticated SSE connections under the verified principal and closes them on revocation', async () => {
    const { dir, remoteClientAuthRuntime } = await createRealClientAuth();
    try {
      const revokedDevice = await remoteClientAuthRuntime.createClient({ label: 'Phone' });
      const otherDevice = await remoteClientAuthRuntime.createClient({ label: 'Tablet' });
      const createUiAuth = await loadCreateUiAuth();
      const tracker = createPrincipalTracker();
      const liveRevocation = {
        trackLiveConnection: ({ principal, close }) => tracker.track({ principal, close }),
        clientRevoked: (clientId) => tracker.closePrincipal(`client:${clientId}`, 'credential-revoked'),
        revokeAllLive: (reason) => tracker.closeAll(reason),
      };
      const auth = createUiAuth({
        password: 'secret',
        clientAuthController: remoteClientAuthRuntime,
        liveRevocation,
      });

      const revokedRes = createEventStreamResponse();
      const otherRes = createEventStreamResponse();
      await auth.requireAuth(eventStreamReq({ authorization: `Bearer ${revokedDevice.token}` }), revokedRes, () => {});
      await auth.requireAuth(eventStreamReq({ authorization: `Bearer ${otherDevice.token}` }), otherRes, () => {});

      // Both streams are tracked under their store-derived principal — never
      // under a client-supplied ID.
      expect(tracker.countPrincipal(`client:${revokedDevice.client.id}`)).toBe(1);
      expect(tracker.countPrincipal(`client:${otherDevice.client.id}`)).toBe(1);
      expect(revokedRes.destroyCalls).toBe(0);

      // The auth-owning revoke route: store write, then immediate close.
      await remoteClientAuthRuntime.revokeClient(revokedDevice.client.id);
      expect(liveRevocation.clientRevoked(revokedDevice.client.id)).toBe(1);

      expect(revokedRes.destroyCalls).toBe(1);
      // The other device keeps its live connection.
      expect(otherRes.destroyCalls).toBe(0);
      expect(tracker.countPrincipal(`client:${otherDevice.client.id}`)).toBe(1);

      // A revoked device cannot reconnect.
      const reconnectRes = createResponse();
      let reconnected = false;
      await auth.requireAuth(eventStreamReq({ authorization: `Bearer ${revokedDevice.token}` }), reconnectRes, () => { reconnected = true; });
      expect(reconnected).toBe(false);
      expect(reconnectRes.statusCode).toBe(401);

      auth.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('closes tracked live connections when global sign-out is requested', async () => {
    const { dir, remoteClientAuthRuntime } = await createRealClientAuth();
    try {
      const created = await remoteClientAuthRuntime.createClient({ label: 'Phone' });
      const createUiAuth = await loadCreateUiAuth();
      const tracker = createPrincipalTracker();
      const closed = [];
      const liveRevocation = {
        trackLiveConnection: ({ principal, close }) => tracker.track({
          principal,
          close: (reason) => {
            closed.push({ principal, reason });
            // Forward to the transport close the auth boundary registered.
            close(reason);
          },
        }),
        revokeAllLive: (reason) => tracker.closeAll(reason),
      };
      const auth = createUiAuth({
        password: 'secret',
        clientAuthController: remoteClientAuthRuntime,
        liveRevocation,
      });

      const loginRes = createResponse();
      await auth.handleSessionCreate({ method: 'POST', headers: {}, body: { password: 'secret' } }, loginRes);
      const sessionCookie = String(loginRes.getHeader('set-cookie') || '').split(';', 1)[0];

      const sseRes = createEventStreamResponse();
      await auth.requireAuth(eventStreamReq({ cookie: sessionCookie }), sseRes, () => {});

      const resetRes = createResponse();
      await auth.requireSessionAuth({ method: 'POST', path: '/auth/reset', headers: { cookie: sessionCookie } }, resetRes, async () => {
        await auth.handleResetAuth({ method: 'POST', path: '/auth/reset', headers: { cookie: sessionCookie } }, resetRes);
      });
      expect(resetRes.body.signedOutEverywhere).toBe(true);
      expect(closed).toEqual([{ principal: expect.any(String), reason: 'signout-everywhere' }]);
      expect(sseRes.destroyCalls).toBe(1);

      // The rotated signing secret denies the old session immediately.
      const afterRes = createResponse();
      let afterCalled = false;
      await auth.requireAuth(eventStreamReq({ cookie: sessionCookie }), afterRes, () => { afterCalled = true; });
      expect(afterCalled).toBe(false);
      expect(afterRes.statusCode).toBe(401);
      auth.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes the pre-verify generation to the tracker so a racing global invalidation is rejected', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const seen = [];
    let generation = 7;
    const liveRevocation = {
      getGeneration: () => generation,
      trackLiveConnection: ({ principal, close, generation: atTrack }) => {
        seen.push({ principal, generation: atTrack });
        return { end: () => {}, revoke: () => false, active: true };
      },
    };
    const auth = createUiAuth({
      password: 'secret',
      clientAuthController: { authenticateBearerToken: async () => null },
      liveRevocation,
    });
    const loginRes = createResponse();
    await auth.handleSessionCreate({ method: 'POST', headers: {}, body: { password: 'secret' } }, loginRes);
    const sessionCookie = String(loginRes.getHeader('set-cookie') || '').split(';', 1)[0];
    // Generation is captured before verification; a rotation racing the
    // await would bump the coordinator, so the captured value must match
    // the pre-verify snapshot, not a post-verify reread.
    generation = 7;
    await auth.requireAuth(eventStreamReq({ cookie: sessionCookie }), createResponse(), () => {});
    expect(seen).toHaveLength(1);
    expect(seen[0].generation).toBe(7);
    auth.dispose();
  });

  it('does not track Files viewer raw-file reads as live connections', async () => {
    const createUiAuth = await loadCreateUiAuth();
    let tracked = 0;
    const liveRevocation = {
      getGeneration: () => 1,
      trackLiveConnection: () => {
        tracked += 1;
        return { end: () => {}, revoke: () => false, active: true };
      },
    };
    const auth = createUiAuth({
      password: 'secret',
      clientAuthController: { authenticateBearerToken: async () => null },
      liveRevocation,
    });
    const loginRes = createResponse();
    await auth.handleSessionCreate({ method: 'POST', headers: {}, body: { password: 'secret' } }, loginRes);
    const sessionCookie = String(loginRes.getHeader('set-cookie') || '').split(';', 1)[0];
    let called = false;
    await auth.requireAuth(
      { method: 'GET', path: '/api/fs/raw', url: '/api/fs/raw?path=%2Ftmp%2Freport.pdf', headers: { cookie: sessionCookie } },
      createResponse(),
      () => { called = true; },
    );
    expect(called).toBe(true);
    expect(tracked).toBe(0);
    await auth.requireAuth(eventStreamReq({ cookie: sessionCookie }), createResponse(), () => {});
    expect(tracked).toBe(1);
    auth.dispose();
  });

  it('refuses global sign-out while PICHAMBER_JWT_SECRET is set without closing live connections', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const previous = process.env.PICHAMBER_JWT_SECRET;
    process.env.PICHAMBER_JWT_SECRET = 'env-secret-for-test';
    try {
      let revokeCalls = 0;
      const liveRevocation = {
        trackLiveConnection: () => ({ end: () => {}, revoke: () => false, active: true }),
        revokeAllLive: () => { revokeCalls += 1; return 0; },
      };
      const auth = createUiAuth({
        password: 'secret',
        clientAuthController: { authenticateBearerToken: async () => null },
        liveRevocation,
      });
      const res = createResponse();
      await auth.handleResetAuth({ method: 'POST', headers: {} }, res);
      expect(res.statusCode).toBe(400);
      expect(String(res.body?.error || '')).toMatch(/PICHAMBER_JWT_SECRET/);
      expect(revokeCalls).toBe(0);
      auth.dispose();
    } finally {
      if (previous === undefined) delete process.env.PICHAMBER_JWT_SECRET;
      else process.env.PICHAMBER_JWT_SECRET = previous;
    }
  });
});

describe('login rate limit socket bucket (F1)', () => {
  const perClientMax = Number(process.env.PICHAMBER_RATE_LIMIT_MAX_ATTEMPTS) || 10;
  const socketMax = perClientMax * 5;

  const loginReq = (xff, socketIp) => ({
    method: 'POST',
    headers: { 'x-forwarded-for': xff },
    socket: { remoteAddress: socketIp },
    body: { password: 'wrong-password' },
  });

  it('locks out XFF rotation from one socket after the socket threshold', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const auth = createUiAuth({ password: 'correct-horse-battery' });
    try {
      // Every guess uses a fresh XFF (fresh per-client bucket) from the same
      // socket: without the socket bucket this would never lock out.
      for (let i = 0; i < socketMax; i++) {
        const res = createResponse();
        await auth.handleSessionCreate(loginReq(`203.0.113.${i % 250 + 1}`, '198.51.100.71'), res);
        expect(res.statusCode).toBe(401);
      }
      const lockedRes = createResponse();
      await auth.handleSessionCreate(loginReq('203.0.113.250', '198.51.100.71'), lockedRes);
      expect(lockedRes.statusCode).toBe(429);
      expect(lockedRes.body?.retryAfter).toBeGreaterThan(0);
    } finally {
      auth.dispose();
    }
  });

  it('keeps distinct sockets independent', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const auth = createUiAuth({ password: 'correct-horse-battery' });
    try {
      // Exhaust the per-client bucket for one XFF on socket A.
      for (let i = 0; i < perClientMax; i++) {
        const res = createResponse();
        await auth.handleSessionCreate(loginReq('198.51.100.72', '192.0.2.11'), res);
        expect(res.statusCode).toBe(401);
      }
      const lockedRes = createResponse();
      await auth.handleSessionCreate(loginReq('198.51.100.72', '192.0.2.11'), lockedRes);
      expect(lockedRes.statusCode).toBe(429);
      // A different socket with a fresh XFF is unaffected (401, not 429).
      const otherRes = createResponse();
      await auth.handleSessionCreate(loginReq('198.51.100.73', '192.0.2.12'), otherRes);
      expect(otherRes.statusCode).toBe(401);
    } finally {
      auth.dispose();
    }
  });

  it('successful login preserves the shared socket bucket', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const auth = createUiAuth({ password: 'correct-horse-battery' });
    try {
      const socketIp = '198.51.100.99';
      // 45 bad guesses with rotating XFF (fresh per-client bucket each)
      // from one socket: only the socket bucket accumulates.
      for (let i = 0; i < 45; i++) {
        const res = createResponse();
        await auth.handleSessionCreate(loginReq(`203.0.113.${i + 1}`, socketIp), res);
        expect(res.statusCode).toBe(401);
      }
      // Owner logs in once from the same socket with a different XFF.
      const okRes = createResponse();
      await auth.handleSessionCreate({
        method: 'POST',
        headers: { 'x-forwarded-for': '198.51.100.200' },
        socket: { remoteAddress: socketIp },
        body: { password: 'correct-horse-battery' },
      }, okRes);
      expect(okRes.statusCode).toBe(200);
      expect(okRes.body?.authenticated).toBe(true);

      // The socket bucket was NOT wiped: a fresh XFF sees the socket
      // remainder (50 - 45 = 5), not a full per-client bucket of 10.
      const probeRes = createResponse();
      await auth.handleSessionCreate(loginReq('203.0.113.210', socketIp), probeRes);
      expect(probeRes.statusCode).toBe(401);
      expect(probeRes.getHeader('x-ratelimit-remaining')).toBe(socketMax - 45);

      // Lockout still arrives at the same total (50 failures) as without
      // the success: probe was #46, so 4 more go through, then 429.
      for (let i = 0; i < 4; i++) {
        const res = createResponse();
        await auth.handleSessionCreate(loginReq(`203.0.113.${220 + i}`, socketIp), res);
        expect(res.statusCode).toBe(401);
      }
      const lockedRes = createResponse();
      await auth.handleSessionCreate(loginReq('203.0.113.230', socketIp), lockedRes);
      expect(lockedRes.statusCode).toBe(429);
    } finally {
      auth.dispose();
    }
  });

  it('successful login resets only the succeeding per-client bucket', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const auth = createUiAuth({ password: 'correct-horse-battery' });
    try {
      const socketIp = '198.51.100.98';
      // 3 failures charged to the succeeding client's own bucket.
      for (let i = 0; i < 3; i++) {
        const res = createResponse();
        await auth.handleSessionCreate(loginReq('198.51.100.201', socketIp), res);
        expect(res.statusCode).toBe(401);
      }
      const okRes = createResponse();
      await auth.handleSessionCreate({
        method: 'POST',
        headers: { 'x-forwarded-for': '198.51.100.201' },
        socket: { remoteAddress: socketIp },
        body: { password: 'correct-horse-battery' },
      }, okRes);
      expect(okRes.body?.authenticated).toBe(true);

      // Fresh budget for that XFF: 10 more failures are all tolerated
      // (socket total stays far below the socket threshold, so a 429 here
      // could only come from the per-client bucket; without the reset the
      // 3 stale failures would lock it after 7 more).
      for (let i = 0; i < perClientMax; i++) {
        const res = createResponse();
        await auth.handleSessionCreate(loginReq('198.51.100.201', socketIp), res);
        expect(res.statusCode).toBe(401);
      }
      const lockedRes = createResponse();
      await auth.handleSessionCreate(loginReq('198.51.100.201', socketIp), lockedRes);
      expect(lockedRes.statusCode).toBe(429);
    } finally {
      auth.dispose();
    }
  });
});

describe('ui auth password verifier', () => {
  const loadVerifierModules = async () => ({
    verifier: await import('./ui-password-verifier.js'),
    jwtSecret: await import('./jwt-secret.js'),
  });

  const login = async (auth, password) => {
    const res = createResponse();
    await auth.handleSessionCreate({
      method: 'POST',
      headers: {},
      socket: { remoteAddress: '127.0.0.1' },
      body: { password },
    }, res);
    return res;
  };

  const readPasskeyBinding = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'ui-passkeys.json'), 'utf8')).passwordBinding;

  it('accepts the password and rejects others when started from a verifier', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const { verifier } = await loadVerifierModules();
    const auth = createUiAuth({ passwordVerifier: verifier.createUiPasswordVerifier('verifier-pass') });
    try {
      expect(auth.enabled).toBe(true);
      const good = await login(auth, 'verifier-pass');
      expect(good.body?.authenticated).toBe(true);
      const bad = await login(auth, 'not-the-password');
      expect(bad.statusCode).toBe(401);
    } finally {
      auth.dispose();
    }
  });

  it('keeps the passkey binding of a plain-text start when the verifier carries it', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const { verifier, jwtSecret } = await loadVerifierModules();
    const plain = createUiAuth({ password: 'binding-pass' });
    plain.handlePasskeyStatus({ headers: { host: 'localhost' } }, createResponse());
    const plainBinding = readPasskeyBinding();
    plain.dispose();

    const relaunched = createUiAuth({
      passwordVerifier: verifier.createUiPasswordVerifier('binding-pass', { bindingSecret: jwtSecret.getOrCreateJwtSecret() }),
    });
    relaunched.handlePasskeyStatus({ headers: { host: 'localhost' } }, createResponse());
    expect(readPasskeyBinding()).toBe(plainBinding);
    relaunched.dispose();
  });

  it('prefers a plain-text password over a verifier', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const { verifier } = await loadVerifierModules();
    const auth = createUiAuth({ password: 'plain-wins', passwordVerifier: verifier.createUiPasswordVerifier('other-pass') });
    try {
      expect((await login(auth, 'plain-wins')).body?.authenticated).toBe(true);
      expect((await login(auth, 'other-pass')).statusCode).toBe(401);
    } finally {
      auth.dispose();
    }
  });

  it('refuses to start without UI auth when the verifier is malformed', async () => {
    const createUiAuth = await loadCreateUiAuth();
    expect(() => createUiAuth({ passwordVerifier: 'scrypt1$broken' })).toThrow(/not valid/);
  });

  it('fails closed at startup on a malformed verifier and clears the secrets from the environment', async () => {
    const { resolveUiAuthStartupCredentials } = await import('./startup-credentials.js');
    const env = { PICHAMBER_UI_PASSWORD_VERIFIER: 'garbage', PICHAMBER_CLI_TOKEN: 'oc_cli_x' };
    expect(() => resolveUiAuthStartupCredentials({}, env)).toThrow(/refusing to start without UI authentication/);
    expect(env).toEqual({});

    const { verifier } = await loadVerifierModules();
    const value = verifier.createUiPasswordVerifier('env-pass');
    const okEnv = { PICHAMBER_UI_PASSWORD_VERIFIER: value, PICHAMBER_CLI_TOKEN: 'oc_cli_token' };
    expect(resolveUiAuthStartupCredentials({}, okEnv)).toEqual({
      password: null,
      passwordVerifier: value,
      cliToken: 'oc_cli_token',
      uiAuthConfigured: true,
    });
    expect(okEnv).toEqual({});
  });
});

describe('ui auth local CLI token', () => {
  const loadCliToken = async () => (await import('./local-cli-auth.js')).createCliToken();
  const cliRequest = (token, { remoteAddress = '127.0.0.1', localAddress = '127.0.0.1', host = '127.0.0.1:3000', headers = {} } = {}) => ({
    method: 'GET',
    path: '/api/pichamber/tailscale/status',
    headers: { host, authorization: `Bearer ${token}`, ...headers },
    socket: { remoteAddress, localAddress },
  });
  const passes = async (auth, req) => {
    let called = false;
    const res = createResponse();
    await auth.requireAuth(req, res, () => { called = true; });
    return called;
  };

  it('authenticates the CLI from loopback without the password', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const token = await loadCliToken();
    const auth = createUiAuth({ password: 'cli-pass', cliToken: token });
    try {
      expect(await passes(auth, cliRequest(token))).toBe(true);
      expect(await passes(auth, cliRequest(token, { remoteAddress: '::1', localAddress: '::1', host: '[::1]:3000' }))).toBe(true);
      expect(await passes(auth, cliRequest(token, { remoteAddress: '::ffff:127.0.0.1', host: 'localhost:3000' }))).toBe(true);
      // A server bound to one LAN address, reached from the same machine.
      expect(await passes(auth, cliRequest(token, { remoteAddress: '192.168.1.5', localAddress: '192.168.1.5', host: '192.168.1.5:3000' }))).toBe(true);
    } finally {
      auth.dispose();
    }
  });

  it('rejects the CLI token from other machines, proxies, and tunnels', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const token = await loadCliToken();
    const auth = createUiAuth({ password: 'cli-pass', cliToken: token });
    try {
      expect(await passes(auth, cliRequest(token, { remoteAddress: '192.168.1.20', localAddress: '192.168.1.5', host: '192.168.1.5:3000' }))).toBe(false);
      expect(await passes(auth, cliRequest(token, { remoteAddress: '203.0.113.9', localAddress: '10.0.0.2', host: '127.0.0.1:3000' }))).toBe(false);
      // Tailscale Serve/Funnel and tunnel connectors arrive over loopback.
      expect(await passes(auth, cliRequest(token, { headers: { 'x-forwarded-for': '100.64.0.7' } }))).toBe(false);
      expect(await passes(auth, cliRequest(token, { headers: { 'tailscale-user-login': 'someone@example.com' } }))).toBe(false);
      expect(await passes(auth, cliRequest(token, { headers: { 'cf-connecting-ip': '203.0.113.9' } }))).toBe(false);
      for (const header of ['x-forwarded-proto', 'x-forwarded-port', 'x-real-ip', 'via', 'x-pichamber-relay-connection']) {
        expect(await passes(auth, cliRequest(token, { headers: { [header]: 'x' } })), header).toBe(false);
      }
      expect(await passes(auth, cliRequest(token, { host: 'box.tailnet.ts.net' }))).toBe(false);
      // Wrong token from loopback.
      expect(await passes(auth, cliRequest(`${token}x`))).toBe(false);
      expect(await passes(auth, cliRequest(await loadCliToken()))).toBe(false);
    } finally {
      auth.dispose();
    }
  });

  it('does not let the CLI token mint URL tokens usable elsewhere', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const token = await loadCliToken();
    const auth = createUiAuth({ password: 'cli-pass', cliToken: token });
    try {
      const mintRes = createResponse();
      await auth.handleUrlAuthToken(cliRequest(token), mintRes);
      const urlToken = mintRes.body?.token;
      expect(typeof urlToken).toBe('string');
      const wsReq = {
        method: 'GET',
        url: `/api/terminal/ws?oc_url_token=${encodeURIComponent(urlToken)}`,
        path: '/api/terminal/ws',
        query: { oc_url_token: urlToken },
        headers: { host: 'box.tailnet.ts.net', upgrade: 'websocket' },
        socket: { remoteAddress: '203.0.113.9' },
      };
      expect(await auth.ensureSessionToken(wsReq, createResponse())).toBeNull();
    } finally {
      auth.dispose();
    }
  });

  it('ignores the CLI token when none is configured', async () => {
    const createUiAuth = await loadCreateUiAuth();
    const token = await loadCliToken();
    const auth = createUiAuth({ password: 'cli-pass' });
    try {
      expect(await passes(auth, cliRequest(token))).toBe(false);
    } finally {
      auth.dispose();
    }
  });
});
