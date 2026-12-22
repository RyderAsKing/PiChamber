import express from 'express';
import request from 'supertest';
import { describe, expect, test } from 'vitest';

import { registerAuthAndAccessRoutes } from './core-routes.js';

const LAN = 'http://192.168.1.20:3000';
const PUBLIC = 'https://pichamber.example.com';
const TAILSCALE = 'https://box.tail1.ts.net';

const lan = (url = LAN) => ({ type: 'lan', url, priority: 10 });
const tunnel = (url = PUBLIC) => ({ type: 'tunnel', url, priority: 10 });
const tailscale = { type: 'tailscale', url: TAILSCALE, mode: 'private', priority: 20 };

const withPublicUrl = { getPublicUrl: () => PUBLIC };
const withTailscale = { getTailscalePairingCandidate: () => tailscale };
const withoutLan = { getPairingTransports: () => ({ local: 'http://127.0.0.1:3000', lan: null, relayAvailable: false }) };

/** Request headers as a reverse proxy at `address` sends them. */
const proxied = (address) => ({ Host: address, 'X-Forwarded-Proto': 'https' });
const rewritten = (forwardedHost, host) => ({ Host: host, 'X-Forwarded-Host': forwardedHost, 'X-Forwarded-Proto': 'https' });

const send = (method, path, headers, overrides = {}) => {
  const app = express();
  registerAuthAndAccessRoutes(app, {
    express,
    tunnelAuthController: { classifyRequestScope: () => 'local' },
    uiAuthController: {
      resolveAuthContext: async () => ({ type: 'session' }),
      requireAuth: (_req, _res, next) => next(),
    },
    remoteClientAuthRuntime: { listClients: async () => [] },
    clientPairingRuntime: { createPairingSession: async () => ({ pairing: { id: 'p1', secret: 's', expiresAt: null } }) },
    readSettingsFromDiskMigrated: async () => ({}),
    normalizeTunnelSessionTtlMs: () => 1000,
    getPairingTransports: () => ({ local: 'http://127.0.0.1:3000', lan: LAN, relayAvailable: false }),
    getDirectCandidateUrls: () => [LAN],
    getServerId: async () => 'server-1',
    getServerLabel: () => 'box',
    ...overrides,
  });
  return request(app)[method](path).set(headers);
};

describe('the addresses a pairing link carries', () => {
  test.each([
    ['opened through a proxy: that address first, then the LAN one', proxied('pichamber.example.com'), { serverUrl: LAN }, {}, [tunnel(), lan()]],
    ['a proxy address with a path: its origin only', proxied('pichamber.example.com/extra'), { serverUrl: LAN }, {}, [tunnel(), lan()]],
    ['a proxy that rewrites Host: the first forwarded one, with its port',
      rewritten('pichamber.example.com:8443, inner.proxy', 'pichamber:3000'), { serverUrl: LAN }, {}, [tunnel(`${PUBLIC}:8443`), lan()]],
    ['opened on this machine: the LAN address', { Host: '127.0.0.1:3000' }, { serverUrl: LAN }, {}, [lan()]],
    ['opened on this machine without a LAN address', { Host: 'localhost:3000' }, {}, {}, [lan('http://localhost:3000')]],
    ['opened at the LAN address: listed once', { Host: '192.168.1.20:3000' }, { serverUrl: LAN }, {}, [lan()]],
    ['a public URL leads when the proxy forwards the container address',
      { Host: '172.17.0.2:3000' }, { serverUrl: 'http://172.17.0.2:3000' }, withPublicUrl, [tunnel(), lan('http://172.17.0.2:3000')]],
    ['opened at the Tailscale address: left to its own entry', proxied('box.tail1.ts.net'), { serverUrl: LAN }, withTailscale, [lan(), tailscale]],
    ['only the Tailscale address: also direct, for older clients',
      proxied('box.tail1.ts.net'), {}, { ...withTailscale, ...withoutLan }, [tunnel(TAILSCALE), tailscale]],
    ['a relay-only link: none', proxied('pichamber.example.com'), { includeDirect: false }, withPublicUrl, []],
  ])('%s', async (_name, headers, body, overrides, candidates) => {
    const response = await send('post', '/api/client-auth/pairing/sessions', headers, overrides)
      .send({ label: 'phone', includeRelay: false, includeDirect: true, ...body });
    expect(response.status).toBe(201);
    expect(response.body.server.candidates).toEqual(candidates);
  });
});

describe('the addresses a paired device refreshes', () => {
  test.each([
    ['on this machine', { Host: '127.0.0.1:3000' }, {}, [lan()]],
    ['the public URL leads', { Host: '127.0.0.1:3000' }, withPublicUrl, [tunnel(), lan()]],
    ['the address the device used is kept', { Host: '192.168.1.10:32145' }, { getDirectCandidateUrls: () => ['http://172.17.0.2:3000'] },
      [lan('http://192.168.1.10:32145'), lan('http://172.17.0.2:3000')]],
    ['the LAN address is listed once', { Host: '192.168.1.20:3000' }, withTailscale, [lan(), tailscale]],
    ['the Tailscale address is left to its own entry', rewritten('box.tail1.ts.net', '127.0.0.1:3000'), withTailscale, [lan(), tailscale]],
  ])('%s', async (_name, headers, overrides, candidates) => {
    const response = await send('get', '/api/client-auth/connection/candidates', headers, overrides);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ label: 'box', serverId: 'server-1', candidates });
  });
});

test.each([
  ['pairing options behind a proxy', '/api/client-auth/pairing/transports', proxied('proxy.internal'), withPublicUrl,
    { lan: LAN, publicUrl: PUBLIC, requestUrl: 'https://proxy.internal' }],
  ['pairing options on this machine', '/api/client-auth/pairing/transports', { Host: '127.0.0.1:3000' }, {}, { publicUrl: null, requestUrl: null }],
  ['Settings, About behind a proxy', '/api/system/addresses', rewritten('pichamber.example.com', '172.17.0.2:3000'), withPublicUrl,
    { publicUrl: PUBLIC, requestUrl: PUBLIC }],
  ['Settings, About on this machine, with the mapped port', '/api/system/addresses', { Host: '127.0.0.1:32145' }, {},
    { publicUrl: null, requestUrl: 'http://127.0.0.1:32145' }],
])('%s name the public URL and the address in use', async (_name, path, headers, overrides, expected) => {
  const response = await send('get', path, headers, overrides);
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject(expected);
});

test('the addresses need a sign-in', async () => {
  const response = await send('get', '/api/system/addresses', { Host: '192.168.1.20:3000' }, {
    ...withPublicUrl,
    uiAuthController: {
      resolveAuthContext: async () => null,
      requireAuth: (_req, res) => res.status(401).json({ error: 'auth required' }),
    },
  });
  expect(response.status).toBe(401);
  expect(response.text).not.toContain('pichamber.example.com');
});
