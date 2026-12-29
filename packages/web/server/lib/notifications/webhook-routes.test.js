import express from 'express';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

import { afterTest, request, serve } from '../http.test-kit.js';
import { createWebhookConfigStore } from './webhook-config-store.js';
import { registerNotificationWebhookRoutes } from './webhook-routes.js';

const startReceiver = async (handler) => {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  afterTest(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return `http://127.0.0.1:${server.address().port}`;
};

const setupApp = async ({ publicUrl = null, timeoutMs = 2_000 } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'pichamber-webhook-routes-'));
  afterTest(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'notifications', 'webhook.json');
  const configStore = createWebhookConfigStore({ file });
  const changed = [];
  const app = express();
  registerNotificationWebhookRoutes(app, {
    express,
    configStore,
    getPublicUrl: () => publicUrl,
    onConfigChanged: async (saved) => { changed.push(saved); },
    timeoutMs,
  });
  const origin = await serve(app);
  return { origin, file, configStore, changed };
};

describe('notification webhook routes', () => {
  test('GET returns redacted defaults and publicUrlConfigured; PUT validates, saves, preserves/clears token, and notifies watcher', async () => {
    const { origin, configStore, changed } = await setupApp({ publicUrl: 'https://pi.example' });

    const initial = await request(`${origin}/api/notifications/webhook`);
    expect(initial).toMatchObject({
      status: 200,
      body: {
        publicUrlConfigured: true,
        config: {
          enabled: false,
          preset: 'generic',
          url: '',
          authTokenConfigured: false,
          events: { completion: true, error: true, inputNeeded: true },
          includeSessionDetails: false,
        },
      },
    });

    // Invalid config returns 400 and never triggers onConfigChanged.
    const invalid = await request(`${origin}/api/notifications/webhook`, {
      method: 'PUT',
      body: { enabled: true, url: '' },
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error).toMatch(/URL is required/);
    expect(changed).toEqual([]);

    // Valid save persists, calls onConfigChanged, and never returns raw token.
    const saved = await request(`${origin}/api/notifications/webhook`, {
      method: 'PUT',
      body: {
        enabled: true,
        preset: 'ntfy',
        url: 'http://127.0.0.1:9999/alerts',
        authToken: 'secret-token-value',
        events: { completion: true, error: false, inputNeeded: true },
        includeSessionDetails: true,
      },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.config).toEqual({
      enabled: true,
      preset: 'ntfy',
      url: 'http://127.0.0.1:9999/alerts',
      authTokenConfigured: true,
      events: { completion: true, error: false, inputNeeded: true },
      includeSessionDetails: true,
    });
    expect(JSON.stringify(saved.body)).not.toContain('secret-token-value');
    expect(changed).toHaveLength(1);
    expect(changed[0].authToken).toBe('secret-token-value');

    // Clearing auth token updates saved state.
    const cleared = await request(`${origin}/api/notifications/webhook`, {
      method: 'PUT',
      body: { clearAuthToken: true },
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.config.authTokenConfigured).toBe(false);
    expect((await configStore.read()).authToken).toBe('');
  });

  test('POST /test uses ONLY the saved config, refuses unsaved URL, and surfaces sanitized delivery failures', async () => {
    const hits = [];
    let nextStatus = 200;
    const receiver = await startReceiver((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        hits.push({ url: req.url, headers: req.headers, body });
        res.writeHead(nextStatus);
        res.end('upstream secret error body');
      });
    });

    const { origin } = await setupApp({ publicUrl: 'https://pi.example' });

    // Refuses test when no URL is saved, even if caller sends one in request body.
    const noUrl = await request(`${origin}/api/notifications/webhook/test`, {
      method: 'POST',
      body: { url: `${receiver}/attacker`, authToken: 'injected' },
    });
    expect(noUrl.status).toBe(400);
    expect(noUrl.body.ok).toBe(false);
    expect(hits).toHaveLength(0);

    // Save a disabled config with a real URL (users can test before enabling!).
    await request(`${origin}/api/notifications/webhook`, {
      method: 'PUT',
      body: {
        enabled: false,
        preset: 'generic',
        url: `${receiver}/saved-hook`,
        authToken: 'saved-secret',
      },
    });

    // POST /test ignores arbitrary URL/token in the body and hits the saved config only.
    const ok = await request(`${origin}/api/notifications/webhook/test`, {
      method: 'POST',
      body: { url: `${receiver}/ignored-body-url`, authToken: 'wrong-token', preset: 'ntfy' },
    });
    expect(ok).toMatchObject({ status: 200, body: { ok: true, status: 200 } });
    expect(hits).toHaveLength(1);
    expect(hits[0].url).toBe('/saved-hook');
    expect(hits[0].headers.authorization).toBe('Bearer saved-secret');
    expect(JSON.parse(hits[0].body)).toMatchObject({
      source: 'pichamber',
      event: 'test',
      url: 'https://pi.example/',
    });

    // Delivery failure returns 502 without leaking saved token or upstream response body.
    nextStatus = 500;
    const failed = await request(`${origin}/api/notifications/webhook/test`, { method: 'POST' });
    expect(failed.status).toBe(502);
    expect(failed.body.ok).toBe(false);
    expect(failed.body.error).toMatch(/HTTP 500/);
    expect(failed.body.error).not.toContain('saved-secret');
    expect(failed.body.error).not.toContain('upstream secret error body');
  });

  test('returns 500 with error payload on corrupt config and 502 on timed-out test endpoint', async () => {
    const { origin, file } = await setupApp({ timeoutMs: 25 });
    const hung = await startReceiver(() => { /* intentionally never responds */ });
    await request(`${origin}/api/notifications/webhook`, {
      method: 'PUT',
      body: { enabled: false, url: `${hung}/slow` },
    });
    const timedOut = await request(`${origin}/api/notifications/webhook/test`, { method: 'POST' });
    expect(timedOut).toEqual({
      status: 502,
      body: { ok: false, error: 'Webhook request timed out.' },
      header: expect.any(Function),
    });

    await writeFile(file, '{broken', 'utf8');
    expect(await request(`${origin}/api/notifications/webhook`)).toMatchObject({
      status: 500,
      body: { error: 'Webhook configuration is invalid' },
    });
    expect(await request(`${origin}/api/notifications/webhook`, { method: 'PUT', body: { enabled: false } })).toMatchObject({
      status: 500,
      body: { error: 'Webhook configuration is invalid' },
    });
    expect(await request(`${origin}/api/notifications/webhook/test`, { method: 'POST' })).toMatchObject({
      status: 500,
      body: { ok: false, error: 'Webhook configuration is invalid' },
    });
  });
});
