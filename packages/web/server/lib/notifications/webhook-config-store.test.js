import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

import { afterTest } from '../http.test-kit.js';
import {
  createWebhookConfigStore,
  createWebhookStateStore,
  publicWebhookConfig,
  WebhookConfigError,
} from './webhook-config-store.js';

const makeTempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pichamber-webhook-store-'));
  afterTest(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

describe('createWebhookConfigStore', () => {
  test('returns defaults when missing and never reads retired notifications.json', async () => {
    const dir = await makeTempDir();
    await writeFile(join(dir, 'notifications.json'), '{not-valid-json', 'utf8');
    const store = createWebhookConfigStore({ file: join(dir, 'notifications', 'webhook.json') });

    expect(await store.read()).toEqual({
      enabled: false,
      preset: 'generic',
      url: '',
      authToken: '',
      events: { completion: true, error: true, inputNeeded: true },
      includeSessionDetails: false,
    });
    expect(await store.readPublic()).toEqual({
      enabled: false,
      preset: 'generic',
      url: '',
      authTokenConfigured: false,
      events: { completion: true, error: true, inputNeeded: true },
      includeSessionDetails: false,
    });
  });

  test('saves atomically with 0600 mode, preserves token on partial edits, and clears token explicitly', async () => {
    const dir = await makeTempDir();
    const file = join(dir, 'notifications', 'webhook.json');
    const store = createWebhookConfigStore({ file });

    const saved = await store.write({
      enabled: true,
      preset: 'ntfy',
      url: ' https://ntfy.example/alerts ',
      authToken: '  tk_secret_123  ',
      events: { error: false },
      includeSessionDetails: true,
    });
    expect(saved).toEqual({
      enabled: true,
      preset: 'ntfy',
      url: 'https://ntfy.example/alerts',
      authToken: 'tk_secret_123',
      events: { completion: true, error: false, inputNeeded: true },
      includeSessionDetails: true,
    });
    expect(publicWebhookConfig(saved)).toEqual({
      enabled: true,
      preset: 'ntfy',
      url: 'https://ntfy.example/alerts',
      authTokenConfigured: true,
      events: { completion: true, error: false, inputNeeded: true },
      includeSessionDetails: true,
    });
    expect('authToken' in publicWebhookConfig(saved)).toBe(false);

    if (process.platform !== 'win32') {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }

    // Partial edit with blank authToken keeps the saved token and untouched events.
    const updated = await store.write({
      preset: 'gotify',
      authToken: '   ',
      events: { inputNeeded: false },
    });
    expect(updated).toEqual({
      enabled: true,
      preset: 'gotify',
      url: 'https://ntfy.example/alerts',
      authToken: 'tk_secret_123',
      events: { completion: true, error: false, inputNeeded: false },
      includeSessionDetails: true,
    });

    // Clearing auth token removes it and disables without requiring URL.
    const cleared = await store.write({ clearAuthToken: true, enabled: false, url: '' });
    expect(cleared.authToken).toBe('');
    expect(cleared.url).toBe('');
    expect(cleared.enabled).toBe(false);
    expect((await store.readPublic()).authTokenConfigured).toBe(false);
  });

  test.each([
    ['non-object update', 'nope', /must be an object/],
    ['array update', [], /must be an object/],
    ['invalid preset', { preset: 'slack' }, /preset must be one of/],
    ['non-string url', { url: 42 }, /URL must be a string/],
    ['oversized url', { url: `https://example.com/${'a'.repeat(2040)}` }, /at most 2048/],
    ['percent-encoded oversized url', { url: `https://example.com/${'é'.repeat(400)}` }, /at most 2048/],
    ['url with newline', { url: 'https://example.com/a\nb' }, /invalid characters/],
    ['url with tab', { url: 'https://example.com/a\tb' }, /invalid characters/],
    ['malformed url', { url: 'not a url' }, /valid http:\/\/ or https:\/\//],
    ['non-http scheme', { url: 'file:///etc/passwd' }, /start with http:\/\/ or https:\/\//],
    ['embedded credentials (user:pass)', { url: 'https://user:pass@example.com/hook' }, /embedded credentials/],
    ['embedded credentials (user only)', { url: 'https://user@example.com/hook' }, /embedded credentials/],
    ['embedded credentials (pass only)', { url: 'https://:pass@example.com/hook' }, /embedded credentials/],
    ['enabled without url', { enabled: true, url: '' }, /URL is required/],
    ['non-boolean enabled', { enabled: 'true' }, /enabled must be a boolean/],
    ['non-boolean includeSessionDetails', { includeSessionDetails: 1 }, /Include session details must be a boolean/],
    ['non-boolean clearAuthToken', { clearAuthToken: 'yes' }, /Clear auth token flag must be a boolean/],
    ['non-object events', { events: ['completion'] }, /events must be an object/],
    ['non-boolean completion toggle', { events: { completion: 'yes' } }, /completion event must be a boolean/],
    ['non-boolean error toggle', { events: { error: 0 } }, /error event must be a boolean/],
    ['non-boolean inputNeeded toggle', { events: { inputNeeded: null } }, /input needed event must be a boolean/],
    ['non-string token', { authToken: 123 }, /token must be a string/],
    ['oversized token', { authToken: 't'.repeat(4097) }, /at most 4096/],
    ['token with newline', { authToken: 'abc\r\nX-Injected: 1' }, /printable ASCII/],
    ['token with non-ascii', { authToken: 'tok-🔥' }, /printable ASCII/],
  ])('rejects %s and preserves previously saved config', async (_label, patch, pattern) => {
    const dir = await makeTempDir();
    const store = createWebhookConfigStore({ file: join(dir, 'notifications', 'webhook.json') });
    const initial = await store.write({ enabled: false, url: 'http://127.0.0.1:8080/hook', authToken: 'keep' });

    const error = await store.write(patch).catch((err) => err);
    expect(error).toBeInstanceOf(WebhookConfigError);
    expect(error.code).toBe('INVALID_WEBHOOK_CONFIG');
    expect(error.message).toMatch(pattern);
    expect(await store.read()).toEqual(initial);
  });

  test('fails visibly when the stored config file is corrupt or invalid', async () => {
    const dir = await makeTempDir();
    const file = join(dir, 'webhook.json');
    const store = createWebhookConfigStore({ file });

    await writeFile(file, '{corrupt', 'utf8');
    await expect(store.read()).rejects.toThrow('Webhook configuration is invalid');
    await expect(store.write({ enabled: false })).rejects.toThrow('Webhook configuration is invalid');

    await writeFile(file, JSON.stringify({ enabled: true, url: '' }), 'utf8');
    await expect(store.read()).rejects.toThrow('Webhook configuration is invalid');
  });
});

describe('createWebhookStateStore', () => {
  test('persists newest notified since per session, recovers from corrupt JSON, trims to 500, and forgets sessions', async () => {
    const dir = await makeTempDir();
    const file = join(dir, 'notifications', 'webhook-state.json');
    const store = createWebhookStateStore({ file });

    expect(await store.read()).toEqual(new Map());

    await store.recordInputNotified('s1', 2000);
    await store.recordInputNotified('s1', 2000);
    expect((await store.read()).get('s1')).toBe(2000);
    // Distinct wait after backward clock step replaces the persisted wait id.
    await store.recordInputNotified('s1', 1000);
    expect((await store.read()).get('s1')).toBe(1000);
    await store.recordInputNotified('s1', 3000);
    await store.recordInputNotified('', 3000);
    await store.recordInputNotified('s2', -1);
    await store.recordInputNotified('s2', Number.NaN);

    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ notifiedInputSince: { s1: 3000 } });
    expect(await store.read()).toEqual(new Map([['s1', 3000]]));
    if (process.platform !== 'win32') {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }

    // Invalid entries on disk are filtered out cleanly on read.
    await writeFile(file, JSON.stringify({ notifiedInputSince: { '': 10, bad: -5, nan: 'x', ok: 100 } }), 'utf8');
    expect(await store.read()).toEqual(new Map([['ok', 100]]));
    await writeFile(file, JSON.stringify({ notifiedInputSince: 'not-an-object' }), 'utf8');
    expect(await store.read()).toEqual(new Map());

    // Trims oldest entries beyond 500 sessions.
    const seeded = {};
    for (let index = 1; index <= 505; index += 1) seeded[`old-${index}`] = index;
    await writeFile(file, JSON.stringify({ notifiedInputSince: seeded }), 'utf8');
    await store.recordInputNotified('newest', 9999);
    const trimmed = await store.read();
    expect(trimmed.size).toBe(500);
    expect(trimmed.get('newest')).toBe(9999);
    expect(trimmed.has('old-1')).toBe(false);
    expect(trimmed.has('old-505')).toBe(true);

    // Forgets one session and ignores unknown/invalid ids.
    await store.forgetSession('newest');
    await store.forgetSession('missing');
    await store.forgetSession('');
    expect((await store.read()).has('newest')).toBe(false);

    // Corrupt file degrades gracefully to empty map instead of blocking alerts.
    await writeFile(file, '{broken', 'utf8');
    expect(await store.read()).toEqual(new Map());
    const raw = await readFile(file, 'utf8');
    expect(raw).toBe('{broken');
  });
});
