import express from 'express';
import request from 'supertest';
import { describe, expect, test, vi } from 'vitest';

import { registerAuthAndAccessRoutes } from './core-routes.js';

const createApp = (overrides = {}) => {
  const app = express();
  registerAuthAndAccessRoutes(app, {
    express,
    tunnelAuthController: {
      classifyRequestScope: () => 'local',
      requireTunnelSession: (_req, _res, next) => next(),
    },
    uiAuthController: {
      resolveAuthContext: async () => ({ type: 'session' }),
      requireAuth: (_req, _res, next) => next(),
    },
    remoteClientAuthRuntime: { listClients: async () => [] },
    clientPairingRuntime: {
      createPairingSession: async () => ({ pairing: { id: 'p1', secret: 's', expiresAt: null } }),
    },
    readSettingsFromDiskMigrated: async () => ({}),
    normalizeTunnelSessionTtlMs: () => 1000,
    ...overrides,
  });
  return app;
};

describe('GET /api/system/diagnostics', () => {
  test('requires auth via the /api gate', async () => {
    const app = createApp({
      uiAuthController: {
        resolveAuthContext: async () => null,
        requireAuth: (_req, res) => res.status(401).json({ error: 'Unauthorized' }),
      },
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

  test('returns 503 when diagnostics collector is not wired', async () => {
    const response = await request(createApp()).get('/api/system/diagnostics');
    expect(response.status).toBe(503);
    expect(response.headers['cache-control']).toBe('no-store');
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
