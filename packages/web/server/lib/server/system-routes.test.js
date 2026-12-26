import http from 'node:http';

import express from 'express';
import request from 'supertest';
import { describe, expect, test, vi } from 'vitest';

import { createApiGate } from '../ui-auth/routes.js';
import { registerServerStatusRoutes, registerSystemRoutes } from './system-routes.js';

const createApp = ({ requireAuth = (_req, _res, next) => next(), getDiagnostics } = {}) => {
  const app = express();
  app.use(express.json());
  app.use('/api', createApiGate({ tunnelAuthController: { classifyRequestScope: () => 'local' }, uiAuthController: { requireAuth } }));
  registerSystemRoutes(app, { publicUrl: null, getDiagnostics });
  return app;
};

describe('GET /api/system/diagnostics', () => {
  test('requires auth via the /api gate', async () => {
    const app = createApp({
      requireAuth: (_req, res) => res.status(401).json({ error: 'Unauthorized' }),
      getDiagnostics: vi.fn(async () => ({ ok: true })),
    });

    const response = await request(app).get('/api/system/diagnostics');
    expect(response.status).toBe(401);
  });

  test('returns no-store JSON from the lazy collector', async () => {
    const payload = {
      generatedAt: '2026-12-20T17:00:00.000Z',
      server: {
        pichamberVersion: '1.1.3',
        piVersion: '1.9.0',
        deploymentKind: 'host',
        platform: 'linux',
        arch: 'x64',
        runtime: { kind: 'node', version: '24.11.1', supported: true, minimum: '22.19.0' },
      },
      tools: {
        git: { status: 'ok', version: '2.47.1' },
        npm: { status: 'ok', version: '11.0.0' },
        gh: { status: 'missing' },
        nono: { status: 'missing' },
      },
      daemons: { liveCount: 1, sandbox: { status: 'unavailable', reason: 'NO_LANDLOCK' } },
    };
    const getDiagnostics = vi.fn(async () => payload);
    const app = createApp({ getDiagnostics });

    const response = await request(app).get('/api/system/diagnostics');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual(payload);
    expect(getDiagnostics).toHaveBeenCalledTimes(1);
  });

  test('coalesces overlapping diagnostics requests onto one collector run', async () => {
    let release;
    let markStarted;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    const getDiagnostics = vi.fn(async () => {
      markStarted();
      await gate;
      return { ok: true };
    });
    const app = createApp({ getDiagnostics });

    const first = new Promise((resolve, reject) => {
      request(app).get('/api/system/diagnostics').end((err, res) => (err ? reject(err) : resolve(res)));
    });
    const second = new Promise((resolve, reject) => {
      request(app).get('/api/system/diagnostics').end((err, res) => (err ? reject(err) : resolve(res)));
    });
    await started;
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();

    const [resA, resB] = await Promise.all([first, second]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(getDiagnostics).toHaveBeenCalledTimes(1);

    const third = await request(app).get('/api/system/diagnostics');
    expect(third.status).toBe(200);
    expect(getDiagnostics).toHaveBeenCalledTimes(2);
  });
});

describe('POST /api/system/probe-url', () => {
  test.each(['127.0.0.1', '::1'])('answers what a server on %s says, and only for this machine', async (host) => {
    const server = http.createServer((_req, res) => res.writeHead(418).end());
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, host, resolve));
    const url = `http://${host.includes(':') ? `[${host}]` : host}:${server.address().port}/`;
    try {
      const probe = (body) => request(createApp()).post('/api/system/probe-url').send(body);
      expect((await probe({ url })).body).toEqual({ ok: true, status: 418 });
      for (const other of ['http://192.168.1.1/', 'http://127.0.0.1.example.com/', 'file:///etc/passwd', undefined]) {
        expect((await probe({ url: other })).status).toBe(400);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('GET /api/system/info offlineMode', () => {
  const createStatusApp = (overrides = {}) => {
    const app = express();
    registerServerStatusRoutes(app, {
      origin: {
        pichamberVersion: '1.1.4',
        runtime: 'web',
        deploymentKind: 'host',
        serverPlatform: 'linux',
      },
      apiOnly: false,
      serverStartedAt: '2026-01-01T00:00:00.000Z',
      getServerPort: () => 3000,
      getServerId: async () => 'srv-1',
      gracefulShutdown: async () => {},
      requireApiAuth: (_req, _res, next) => next(),
      ...overrides,
    });
    return app;
  };

  test('reports offlineMode false by default', async () => {
    const response = await request(createStatusApp()).get('/api/system/info');
    expect(response.status).toBe(200);
    expect(response.body.offlineMode).toBe(false);
    expect(response.body.pichamberVersion).toBe('1.1.4');
  });

  test('reports offlineMode true when enabled', async () => {
    const response = await request(createStatusApp({ offlineMode: true })).get('/api/system/info');
    expect(response.status).toBe(200);
    expect(response.body.offlineMode).toBe(true);
  });
});
