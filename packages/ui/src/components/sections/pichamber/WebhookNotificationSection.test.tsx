import { deferred, mount, setGlobal, settle, until } from '@/test-kit/page';
import { beforeEach, describe, expect, test } from 'bun:test';
import React from 'react';

import { TooltipProvider } from '@/components/ui/tooltip';
import { switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { NotificationSettings } from './NotificationSettings';
import type { WebhookPublicConfig } from './WebhookNotificationSection';

type ServerState = {
  config: WebhookPublicConfig;
  publicUrlConfigured: boolean;
  loadResponse: Response | null;
  saveResponse: Response | null;
  testResponse: Response | null;
  puts: Array<Record<string, unknown>>;
  tests: number;
};

const makeServer = (overrides: Partial<ServerState> = {}): ServerState => ({
  config: {
    enabled: false,
    preset: 'generic',
    url: '',
    authTokenConfigured: false,
    events: { completion: true, error: true, inputNeeded: true },
    includeSessionDetails: false,
  },
  publicUrlConfigured: false,
  loadResponse: null,
  saveResponse: null,
  testResponse: null,
  puts: [],
  tests: 0,
  ...overrides,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

const installFakeServers = (
  servers: Record<string, ServerState>,
  onRequest?: (url: URL, method: string) => Promise<Response> | null,
) => {
  const fetchMock = async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : input.toString();
    const url = new URL(raw, 'http://server-a.local');
    const server = servers[url.origin] ?? servers['http://server-a.local'];
    const method = (init?.method ?? 'GET').toUpperCase();
    const intercepted = onRequest?.(url, method);
    if (intercepted) return intercepted;

    if (url.pathname === '/api/notifications/webhook' && method === 'GET') {
      if (server.loadResponse) return server.loadResponse.clone();
      return json({ config: structuredClone(server.config), publicUrlConfigured: server.publicUrlConfigured });
    }
    if (url.pathname === '/api/notifications/webhook' && method === 'PUT') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      server.puts.push(body);
      if (server.saveResponse) return server.saveResponse.clone();
      if (typeof body.enabled === 'boolean') server.config.enabled = body.enabled;
      if (typeof body.preset === 'string') server.config.preset = body.preset as WebhookPublicConfig['preset'];
      if (typeof body.url === 'string') server.config.url = body.url;
      if (body.clearAuthToken === true) server.config.authTokenConfigured = false;
      else if (typeof body.authToken === 'string' && body.authToken.trim()) server.config.authTokenConfigured = true;
      if (body.events && typeof body.events === 'object') {
        server.config.events = { ...server.config.events, ...(body.events as Partial<WebhookPublicConfig['events']>) };
      }
      if (typeof body.includeSessionDetails === 'boolean') server.config.includeSessionDetails = body.includeSessionDetails;
      return json({ config: structuredClone(server.config), publicUrlConfigured: server.publicUrlConfigured });
    }
    if (url.pathname === '/api/notifications/webhook/test' && method === 'POST') {
      server.tests += 1;
      if (server.testResponse) return server.testResponse.clone();
      return json({ ok: true, status: 200 });
    }
    return json({ ok: true });
  };
  setGlobal('fetch', fetchMock as unknown as typeof fetch);
};

const renderPage = () => mount(
  <TooltipProvider>
    <NotificationSettings />
  </TooltipProvider>,
);

const isDisabled = (element: { getAttribute: (name: string) => string | null }) => element.getAttribute('disabled') !== null;

beforeEach(() => {
  switchRuntimeEndpoint({ apiBaseUrl: 'http://server-a.local', runtimeKey: 'server-a' });
});

describe('WebhookNotificationSection', () => {
  test('saves preset/URL/token/toggles, tracks dirty state for every field, clears token, and tests saved config', async () => {
    const serverA = makeServer();
    const initialLoad = deferred<Response>();
    installFakeServers({ 'http://server-a.local': serverA }, (url, method) => (
      url.pathname === '/api/notifications/webhook' && method === 'GET' ? initialLoad.promise : null
    ));

    const page = await renderPage();
    expect(page.text()).toContain('Loading webhook settings...');
    initialLoad.resolve(json({ config: structuredClone(serverA.config), publicUrlConfigured: false }));
    await until(() => page.has('Enable webhook notifications'));
    expect(page.has('Enable webhook notifications')).toBe(true);

    // Starts collapsed with no URL saved, and enabling locally does not PUT until Save.
    expect(page.has('Webhook endpoint URL')).toBe(false);
    await page.click('Enable webhook notifications');
    expect(serverA.puts).toHaveLength(0);
    expect(page.has('Webhook endpoint URL')).toBe(true);
    expect(page.text()).toContain('PICHAMBER_PUBLIC_URL');
    expect(isDisabled(page.find('Save'))).toBe(true); // URL still required when enabled.
    expect(isDisabled(page.find('Send test webhook'))).toBe(true);

    // Configure Gotify preset, URL, token, event toggles, and privacy opt-in.
    await page.pick('Webhook format', 'Gotify');
    await page.type('Webhook endpoint URL', 'https://gotify.example');
    await page.type('Webhook auth token', 'app-key-123');
    await page.click('Send webhook when work fails');
    await page.click('Include session title and directory in webhook payloads');
    expect(isDisabled(page.find('Save'))).toBe(false);
    expect(isDisabled(page.find('Send test webhook'))).toBe(true);

    await page.click('Save');
    await until(() => serverA.puts.length === 1);
    expect(serverA.puts).toHaveLength(1);
    expect(serverA.puts[0]).toEqual({
      enabled: true,
      preset: 'gotify',
      url: 'https://gotify.example',
      authToken: 'app-key-123',
      events: { completion: true, error: false, inputNeeded: true },
      includeSessionDetails: true,
    });
    expect(page.has('Clear token')).toBe(true);
    expect(page.find('Webhook auth token').getAttribute('placeholder')).toContain('Saved (type to replace)');
    expect(isDisabled(page.find('Save'))).toBe(true);
    expect(isDisabled(page.find('Send test webhook'))).toBe(false);

    // Every single field flips Save from disabled -> enabled on its own (dirty-check coverage).
    await page.pick('Webhook format', 'ntfy');
    expect(isDisabled(page.find('Save'))).toBe(false);
    await page.pick('Webhook format', 'Gotify');
    expect(isDisabled(page.find('Save'))).toBe(true);

    await page.type('Webhook auth token', 'replacement');
    expect(isDisabled(page.find('Save'))).toBe(false);
    await page.type('Webhook auth token', '');
    expect(isDisabled(page.find('Save'))).toBe(true);

    await page.click('Send webhook when work is completed');
    expect(isDisabled(page.find('Save'))).toBe(false);
    await page.click('Send webhook when work is completed');
    expect(isDisabled(page.find('Save'))).toBe(true);

    await page.click('Send webhook when an extension is waiting for your answer');
    expect(isDisabled(page.find('Save'))).toBe(false);
    await page.click('Send webhook when an extension is waiting for your answer');
    expect(isDisabled(page.find('Save'))).toBe(true);

    // Send test webhook shows sending state and confirms success.
    await page.click('Send test webhook');
    await until(() => page.text().includes('Test webhook sent.'));
    expect(page.text()).toContain('Test webhook sent.');
    expect(serverA.tests).toBe(1);

    // Editing a field clears the previous test notice, and saving without a new token omits authToken.
    await page.click('Send webhook when work is completed');
    expect(page.text()).not.toContain('Test webhook sent.');
    await page.click('Save');
    await until(() => serverA.puts.length === 2);
    expect('authToken' in serverA.puts[1]).toBe(false);
    expect(serverA.puts[1]).toMatchObject({ events: { completion: false, error: false, inputNeeded: true } });

    // Clear token can be undone with Keep token, or committed on Save.
    await page.click('Clear token');
    expect(page.text()).toContain('Saved token will be removed when you save.');
    expect(isDisabled(page.find('Save'))).toBe(false);
    await page.click('Keep token');
    expect(page.text()).not.toContain('Saved token will be removed when you save.');
    expect(isDisabled(page.find('Save'))).toBe(true);

    await page.click('Clear token');
    await page.click('Send webhook when an extension is waiting for your answer');
    await page.click('Save');
    await until(() => serverA.puts.length === 3);
    expect(serverA.puts[2]).toMatchObject({
      clearAuthToken: true,
      events: { completion: false, error: false, inputNeeded: false },
    });
    expect(page.has('Clear token')).toBe(false);

    // Toggling off and back on when clean with a saved URL commits immediately.
    await page.click('Enable webhook notifications');
    await until(() => serverA.puts.length === 4);
    expect(serverA.puts[3]).toEqual({ enabled: false });
    await page.click('Enable webhook notifications');
    await until(() => serverA.puts.length === 5);
    expect(serverA.puts[4]).toEqual({ enabled: true });
  });

  test('surfaces load, save, test, and malformed-response errors without pretending defaults', async () => {
    const serverA = makeServer({ loadResponse: json({ error: 'Webhook configuration is invalid' }, 500) });
    installFakeServers({ 'http://server-a.local': serverA });

    const page = await renderPage();
    await until(() => page.text().includes('Webhook configuration is invalid'));
    expect(page.text()).toContain('Webhook configuration is invalid');
    expect(page.has('Enable webhook notifications')).toBe(false);

    // Malformed 200 payload missing `config` also fails visibly instead of assuming defaults.
    serverA.loadResponse = json({}, 200);
    await page.click('Retry');
    await until(() => page.text().includes('Failed to load webhook settings.'));
    expect(page.text()).toContain('Failed to load webhook settings.');

    // Retry recovers once the server responds cleanly.
    serverA.loadResponse = null;
    serverA.config.url = 'https://ntfy.example/alerts';
    serverA.config.preset = 'ntfy';
    serverA.publicUrlConfigured = true;
    await page.click('Retry');
    await until(() => page.has('Webhook endpoint URL'));
    expect(page.has('Webhook endpoint URL')).toBe(true);
    expect(page.text()).not.toContain('PICHAMBER_PUBLIC_URL');

    // Save error is displayed visibly and cleared on next edit.
    serverA.saveResponse = json({ error: 'Webhook URL must start with http:// or https://.' }, 400);
    await page.type('Webhook endpoint URL', 'ftp://bad');
    await page.click('Save');
    await until(() => page.text().includes('Webhook URL must start with http:// or https://.'));
    expect(page.text()).toContain('Webhook URL must start with http:// or https://.');

    // Revert to saved URL and test a 502 delivery failure and a malformed ok:false response.
    await page.type('Webhook endpoint URL', 'https://ntfy.example/alerts');
    expect(page.text()).not.toContain('Webhook URL must start with http:// or https://.');
    serverA.testResponse = json({ ok: false, error: 'Webhook endpoint responded with HTTP 500.' }, 502);
    await page.click('Send test webhook');
    await until(() => page.text().includes('Webhook endpoint responded with HTTP 500.'));
    expect(page.text()).toContain('Webhook endpoint responded with HTTP 500.');

    serverA.testResponse = json({ ok: false }, 200);
    await page.click('Send test webhook');
    await until(() => page.text().includes('Failed to send test webhook.'));
    expect(page.text()).toContain('Failed to send test webhook.');
  });

  test('reloads active server settings on runtime switch and ignores late responses from the previous server', async () => {
    const serverA = makeServer({
      config: {
        enabled: true,
        preset: 'ntfy',
        url: 'https://ntfy.server-a.example/topic',
        authTokenConfigured: true,
        events: { completion: true, error: true, inputNeeded: true },
        includeSessionDetails: false,
      },
    });
    const serverB = makeServer({
      publicUrlConfigured: true,
      config: {
        enabled: true,
        preset: 'gotify',
        url: 'https://gotify.server-b.example',
        authTokenConfigured: false,
        events: { completion: false, error: true, inputNeeded: true },
        includeSessionDetails: true,
      },
    });
    const slowTestA = deferred<Response>();
    installFakeServers(
      { 'http://server-a.local': serverA, 'http://server-b.local': serverB },
      (url, method) => (url.origin === 'http://server-a.local' && url.pathname.endsWith('/test') && method === 'POST'
        ? slowTestA.promise
        : null),
    );

    const page = await renderPage();
    await until(() => page.has('Webhook endpoint URL')
      && (page.find('Webhook endpoint URL') as unknown as HTMLInputElement).value === 'https://ntfy.server-a.example/topic');
    expect((page.find('Webhook endpoint URL') as unknown as HTMLInputElement).value).toBe('https://ntfy.server-a.example/topic');

    // Start a slow test on server A, switch to server B before it finishes, then resolve server A's response.
    await page.click('Send test webhook');
    await settle(() => {
      switchRuntimeEndpoint({ apiBaseUrl: 'http://server-b.local', runtimeKey: 'server-b' });
    });
    await until(() => page.has('Webhook endpoint URL')
      && (page.find('Webhook endpoint URL') as unknown as HTMLInputElement).value === 'https://gotify.server-b.example');
    expect((page.find('Webhook endpoint URL') as unknown as HTMLInputElement).value).toBe('https://gotify.server-b.example');

    slowTestA.resolve(json({ ok: true, status: 200 }));
    await settle(20);
    expect(page.text()).not.toContain('Test webhook sent.');
    expect(page.has('Clear token')).toBe(false);
    expect(page.text()).not.toContain('PICHAMBER_PUBLIC_URL');
  });
});
