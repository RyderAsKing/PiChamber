import http from 'node:http';
import { describe, expect, test } from 'vitest';

import { afterTest } from '../http.test-kit.js';
import {
  buildWebhookRequest,
  sendWebhookNotification,
  WebhookDeliveryError,
} from './webhook-delivery.js';

const FIXED_NOW = () => Date.parse('2026-12-28T12:00:00.000Z');

const startHttpServer = async (handler) => {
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

describe('buildWebhookRequest', () => {
  test('throws when webhook URL is missing', () => {
    expect(() => buildWebhookRequest({
      config: { preset: 'generic', url: '' },
      alert: { event: 'completion', sessionId: 's1' },
    })).toThrow(WebhookDeliveryError);
  });

  test('omits session title, directory, and url by default (zero-leak contract)', () => {
    const req = buildWebhookRequest({
      config: {
        preset: 'generic',
        url: 'https://hooks.example/pichamber',
        authToken: 'secret-token',
        includeSessionDetails: false,
      },
      alert: {
        event: 'completion',
        sessionId: 'sess/1',
        sessionTitle: 'Sensitive title',
        directory: '/private/repo',
        tag: 'pichamber:completion:sess/1:4',
        prompt: 'never include',
      },
      publicUrl: null,
      now: FIXED_NOW,
    });

    expect(req.url).toBe('https://hooks.example/pichamber');
    expect(req.method).toBe('POST');
    expect(req.headers).toEqual({
      'Content-Type': 'application/json',
      'User-Agent': 'PiChamber',
      Authorization: 'Bearer secret-token',
    });
    expect(JSON.parse(req.body)).toEqual({
      source: 'pichamber',
      event: 'completion',
      title: 'Work completed',
      message: 'Open PiChamber to review the session.',
      tag: 'pichamber:completion:sess/1:4',
      timestamp: '2026-12-28T12:00:00.000Z',
      sessionId: 'sess/1',
    });

    // Test event omits sessionId; blank sessionId omits session url even with publicUrl.
    const testReq = buildWebhookRequest({
      config: { preset: 'generic', url: 'https://hooks.example/pichamber', authToken: '', includeSessionDetails: true },
      alert: { event: 'test', sessionId: 'ignored', sessionTitle: 'ignored' },
      publicUrl: 'https://pi.example',
      now: FIXED_NOW,
    });
    expect(JSON.parse(testReq.body)).toEqual({
      source: 'pichamber',
      event: 'test',
      title: 'Test notification',
      message: 'PiChamber webhook notifications are working.',
      tag: 'pichamber:test',
      timestamp: '2026-12-28T12:00:00.000Z',
      url: 'https://pi.example/',
    });

    const blankIdReq = buildWebhookRequest({
      config: { preset: 'generic', url: 'https://hooks.example/pichamber', authToken: '', includeSessionDetails: false },
      alert: { event: 'completion', sessionId: '   ' },
      publicUrl: 'https://pi.example',
      now: FIXED_NOW,
    });
    expect(JSON.parse(blankIdReq.body).url).toBeUndefined();
  });

  test('includes sanitized session details and full publicUrl link when enabled', () => {
    const req = buildWebhookRequest({
      config: {
        preset: 'generic',
        url: 'https://hooks.example/pichamber',
        authToken: '',
        includeSessionDetails: true,
      },
      alert: {
        event: 'input_needed',
        inputKind: 'approval',
        sessionId: 'sess 1',
        sessionTitle: 'Deploy\r\nproduction\0build',
        directory: '/srv/app\nmain',
        tag: 'pichamber:input:sess 1:100',
      },
      publicUrl: 'https://pichamber.example.com/',
      now: FIXED_NOW,
    });

    expect(req.headers.Authorization).toBeUndefined();
    expect(JSON.parse(req.body)).toEqual({
      source: 'pichamber',
      event: 'input_needed',
      inputKind: 'approval',
      title: 'Approval needed',
      message: 'Deploy production build',
      tag: 'pichamber:input:sess 1:100',
      timestamp: '2026-12-28T12:00:00.000Z',
      sessionId: 'sess 1',
      url: 'https://pichamber.example.com/?session=sess%201',
      sessionTitle: 'Deploy production build',
      directory: '/srv/app main',
    });
  });

  test.each([
    ['completion', { event: 'completion', sessionId: 's1' }, { Title: 'Work completed', Priority: 'default', Tags: 'white_check_mark' }],
    ['error', { event: 'error', sessionId: 's1' }, { Title: 'Work failed', Priority: 'high', Tags: 'x' }],
    ['input', { event: 'input_needed', inputKind: 'input', sessionId: 's1' }, { Title: 'Input needed', Priority: 'high', Tags: 'bell' }],
    ['approval', { event: 'input_needed', inputKind: 'approval', sessionId: 's1' }, { Title: 'Approval needed', Priority: 'high', Tags: 'bell' }],
    ['test', { event: 'test', sessionId: 'ignored', sessionTitle: 'ignored', directory: '/ignored' }, { Title: 'Test notification', Priority: 'default', Tags: 'white_check_mark' }],
  ])('formats ntfy preset for %s with ASCII headers and UTF-8 body', (_label, alert, expectedHeaders) => {
    const req = buildWebhookRequest({
      config: {
        preset: 'ntfy',
        url: 'https://ntfy.example/topic',
        authToken: 'tk_abc',
        includeSessionDetails: true,
      },
      alert: { sessionTitle: 'Fix café 🚀', directory: '/repo/app', ...alert },
      publicUrl: alert.event === 'error' ? null : 'https://pi.example',
      now: FIXED_NOW,
    });

    expect(req.headers).toMatchObject({
      'Content-Type': 'text/plain; charset=utf-8',
      'User-Agent': 'PiChamber',
      Authorization: 'Bearer tk_abc',
      ...expectedHeaders,
    });
    if (alert.event === 'error') {
      expect(req.headers.Click).toBeUndefined();
    } else if (alert.event === 'test') {
      expect(req.headers.Click).toBe('https://pi.example/');
      expect(req.body).toBe('PiChamber webhook notifications are working.');
    } else {
      expect(req.headers.Click).toBe('https://pi.example/?session=s1');
      expect(req.body).toBe('Fix café 🚀\n/repo/app');
    }
  });

  test('formats gotify preset, appends /message for bare origins, preserves explicit paths, and sets X-Gotify-Key', () => {
    const bare = buildWebhookRequest({
      config: {
        preset: 'gotify',
        url: 'https://gotify.example',
        authToken: 'A_gotify_app_key',
        includeSessionDetails: false,
      },
      alert: { event: 'error', sessionId: 's9' },
      publicUrl: 'https://pi.example',
    });
    expect(bare.url).toBe('https://gotify.example/message');
    expect(bare.headers).toEqual({
      'Content-Type': 'application/json',
      'User-Agent': 'PiChamber',
      'X-Gotify-Key': 'A_gotify_app_key',
    });
    expect(JSON.parse(bare.body)).toEqual({
      title: 'Work failed',
      message: 'Open PiChamber to review the session.',
      priority: 7,
      extras: { 'client::notification': { click: { url: 'https://pi.example/?session=s9' } } },
    });

    const explicit = buildWebhookRequest({
      config: {
        preset: 'gotify',
        url: 'https://gotify.example/sub/message?token=ignored',
        authToken: '',
        includeSessionDetails: true,
      },
      alert: { event: 'completion', sessionId: 's9', sessionTitle: 'Done', directory: '/w' },
      publicUrl: null,
    });
    expect(explicit.url).toBe('https://gotify.example/sub/message?token=ignored');
    expect(explicit.headers['X-Gotify-Key']).toBeUndefined();
    expect(JSON.parse(explicit.body)).toEqual({
      title: 'Work completed',
      message: 'Done\n/w',
      priority: 5,
    });
  });
});

describe('sendWebhookNotification', () => {
  test('delivers over real HTTP, follows same-origin 307/308 with auth, and strips auth across origins', async () => {
    const received = [];
    const originA = await startHttpServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        received.push({ origin: 'A', method: req.method, url: req.url, headers: req.headers, body });
        if (req.url === '/hop-same') {
          res.writeHead(307, { Location: '/final' });
          res.end();
          return;
        }
        if (req.url === '/hop-cross') {
          res.writeHead(308, { Location: `${originB}/cross-target` });
          res.end();
          return;
        }
        if (req.url === '/hop-bounce') {
          res.writeHead(307, { Location: `${originB}/bounce-back` });
          res.end();
          return;
        }
        res.writeHead(204);
        res.end();
      });
    });
    const originB = await startHttpServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        received.push({ origin: 'B', method: req.method, url: req.url, headers: req.headers, body });
        if (req.url === '/bounce-back') {
          res.writeHead(307, { Location: `${originA}/final` });
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    const same = await sendWebhookNotification({
      config: { preset: 'generic', url: `${originA}/hop-same`, authToken: 'secret-bearer', includeSessionDetails: false },
      alert: { event: 'test' },
      now: FIXED_NOW,
    });
    expect(same).toEqual({ ok: true, status: 204 });
    expect(received[1].url).toBe('/final');
    expect(received[1].method).toBe('POST');
    expect(received[1].headers.authorization).toBe('Bearer secret-bearer');

    const cross = await sendWebhookNotification({
      config: { preset: 'gotify', url: `${originA}/hop-cross`, authToken: 'secret-gotify', includeSessionDetails: false },
      alert: { event: 'test' },
      now: FIXED_NOW,
    });
    expect(cross).toEqual({ ok: true, status: 200 });
    expect(received[2].headers['x-gotify-key']).toBe('secret-gotify');
    expect(received[3].origin).toBe('B');
    expect(received[3].method).toBe('POST');
    expect(received[3].headers['x-gotify-key']).toBeUndefined();
    expect(received[3].headers['content-type']).toBe('application/json');
    expect(received[3].headers['user-agent']).toBe('PiChamber');
    expect(JSON.parse(received[3].body).title).toBe('Test notification');

    // Cross-origin redirect with Bearer auth strips Authorization and keeps it stripped even if redirected back.
    await sendWebhookNotification({
      config: { preset: 'generic', url: `${originA}/hop-bounce`, authToken: 'secret-bearer', includeSessionDetails: false },
      alert: { event: 'test' },
      now: FIXED_NOW,
    });
    expect(received[4].headers.authorization).toBe('Bearer secret-bearer');
    expect(received[5].headers.authorization).toBeUndefined();
    expect(received[5].headers['content-type']).toBe('application/json');
    expect(received[6].origin).toBe('A');
    expect(received[6].headers.authorization).toBeUndefined();
  });

  test('drains response body on 2xx success', async () => {
    let drained = false;
    const result = await sendWebhookNotification({
      config: { preset: 'generic', url: 'https://hooks.example/a', authToken: '', includeSessionDetails: false },
      alert: { event: 'test' },
      fetchImpl: async () => ({
        status: 200,
        headers: { get: () => null },
        body: { cancel: async () => { drained = true; } },
      }),
    });
    expect(result).toEqual({ ok: true, status: 200 });
    expect(drained).toBe(true);
  });

  test.each([
    ['HTTP 300 boundary', 'https://hooks.example/a', [{ status: 300 }], 300, /responded with HTTP 300/],
    ['301 redirect', 'https://hooks.example/a', [{ status: 301, location: 'https://hooks.example/b' }], 301, /redirected \(HTTP 301\)/],
    ['302 redirect', 'https://hooks.example/a', [{ status: 302, location: 'https://hooks.example/login' }], 302, /redirected \(HTTP 302\)/],
    ['303 redirect', 'https://hooks.example/a', [{ status: 303, location: 'https://hooks.example/other' }], 303, /redirected \(HTTP 303\)/],
    ['missing Location header', 'https://hooks.example/a', [{ status: 307 }], 307, /without a Location header/],
    ['non-http redirect', 'https://hooks.example/a', [{ status: 307, location: 'file:///etc/passwd' }], 307, /must use http:\/\/ or https:\/\//],
    ['redirect with credentials', 'https://hooks.example/a', [{ status: 307, location: 'https://user@hooks.example/b' }], 307, /embedded credentials/],
    ['https to http downgrade', 'https://hooks.example/a', [{ status: 308, location: 'http://hooks.example/b' }], 308, /downgrade from HTTPS to HTTP/],
    ['more than 3 redirect hops', 'https://hooks.example/0', [
      { status: 307, location: 'https://hooks.example/1' },
      { status: 307, location: 'https://hooks.example/2' },
      { status: 307, location: 'https://hooks.example/3' },
      { status: 307, location: 'https://hooks.example/4' },
    ], 307, /too many times/],
    ['HTTP 401 without leaking token', 'https://hooks.example/a', [{ status: 401, body: 'invalid super-secret-token' }], 401, /responded with HTTP 401/],
  ])('refuses %s', async (_label, startUrl, responses, expectedStatus, pattern) => {
    let index = 0;
    const cancelled = [];
    const fetchImpl = async () => {
      const next = responses[index++];
      const cancel = async () => { cancelled.push(index); };
      return {
        status: next.status,
        headers: { get: (name) => (name.toLowerCase() === 'location' ? next.location ?? null : null) },
        body: { cancel },
      };
    };

    const error = await sendWebhookNotification({
      config: { preset: 'generic', url: startUrl, authToken: 'super-secret-token', includeSessionDetails: false },
      alert: { event: 'test' },
      fetchImpl,
    }).catch((err) => err);

    expect(error).toBeInstanceOf(WebhookDeliveryError);
    expect(error.status).toBe(expectedStatus);
    expect(error.message).toMatch(pattern);
    expect(error.message).not.toContain('super-secret-token');
    expect(cancelled.length).toBe(responses.length);
  });

  test('sanitizes network errors and enforces overall timeout even on hung transports', async () => {
    const netError = await sendWebhookNotification({
      config: { preset: 'generic', url: 'https://hooks.example/a', authToken: 'secret-xyz', includeSessionDetails: false },
      alert: { event: 'test' },
      fetchImpl: async () => { throw new Error('ECONNREFUSED secret-xyz'); },
    }).catch((err) => err);
    expect(netError).toBeInstanceOf(WebhookDeliveryError);
    expect(netError.message).toBe('Could not reach webhook endpoint.');
    expect(netError.message).not.toContain('secret-xyz');

    await expect(sendWebhookNotification({
      config: { preset: 'generic', url: 'https://hooks.example/a', authToken: '', includeSessionDetails: false },
      alert: { event: 'test' },
      fetchImpl: async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); },
    })).rejects.toThrow('Webhook request timed out.');

    let aborted = false;
    await expect(sendWebhookNotification({
      config: { preset: 'generic', url: 'https://hooks.example/a', authToken: '', includeSessionDetails: false },
      alert: { event: 'test' },
      timeoutMs: 15,
      fetchImpl: (_url, { signal }) => new Promise(() => {
        signal.addEventListener('abort', () => { aborted = true; });
      }),
    })).rejects.toThrow('Webhook request timed out.');
    expect(aborted).toBe(true);

    // Pre-aborted and mid-flight external AbortSignal cancel promptly.
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await expect(sendWebhookNotification({
      config: { preset: 'generic', url: 'https://hooks.example/a', authToken: '', includeSessionDetails: false },
      alert: { event: 'test' },
      signal: alreadyAborted.signal,
      fetchImpl: async () => { throw new Error('should not be called'); },
    })).rejects.toThrow('Webhook request cancelled.');

    const shutdown = new AbortController();
    let shutdownAborted = false;
    const inflight = sendWebhookNotification({
      config: { preset: 'generic', url: 'https://hooks.example/a', authToken: '', includeSessionDetails: false },
      alert: { event: 'test' },
      timeoutMs: 5_000,
      signal: shutdown.signal,
      fetchImpl: (_url, { signal }) => new Promise(() => {
        signal.addEventListener('abort', () => { shutdownAborted = true; });
      }),
    });
    shutdown.abort();
    await expect(inflight).rejects.toThrow('Webhook request cancelled.');
    expect(shutdownAborted).toBe(true);
  });
});
