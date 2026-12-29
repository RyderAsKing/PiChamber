import { readFile } from 'node:fs/promises';

import { writeFileAtomic } from '../fs/atomic-write.js';
import { withCrossProcessLock } from '../server/cross-process-lock.js';

const WEBHOOK_PRESETS = Object.freeze(['generic', 'ntfy', 'gotify']);

const MAX_URL_CHARS = 2048;
const MAX_TOKEN_CHARS = 4096;
const MAX_TRACKED_INPUT_SESSIONS = 500;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

export class WebhookConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WebhookConfigError';
    this.code = 'INVALID_WEBHOOK_CONFIG';
  }
}

const DEFAULT_EVENTS = Object.freeze({
  completion: true,
  error: true,
  inputNeeded: true,
});

const DEFAULT_WEBHOOK_CONFIG = Object.freeze({
  enabled: false,
  preset: 'generic',
  url: '',
  authToken: '',
  events: DEFAULT_EVENTS,
  includeSessionDetails: false,
});

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const normalizePreset = (value, fallback = 'generic') => {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !WEBHOOK_PRESETS.includes(value)) {
    throw new WebhookConfigError(`Webhook preset must be one of: ${WEBHOOK_PRESETS.join(', ')}.`);
  }
  return value;
};

const normalizeUrl = (value, fallback = '') => {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') throw new WebhookConfigError('Webhook URL must be a string.');
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length > MAX_URL_CHARS) {
    throw new WebhookConfigError(`Webhook URL must be at most ${MAX_URL_CHARS} characters.`);
  }
  if (CONTROL_CHARS.test(trimmed)) {
    throw new WebhookConfigError('Webhook URL contains invalid characters.');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WebhookConfigError('Webhook URL must be a valid http:// or https:// address.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WebhookConfigError('Webhook URL must start with http:// or https://.');
  }
  if (parsed.username || parsed.password) {
    throw new WebhookConfigError('Webhook URL must not contain embedded credentials; use the auth token field instead.');
  }
  const serialized = parsed.toString();
  if (serialized.length > MAX_URL_CHARS) {
    throw new WebhookConfigError(`Webhook URL must be at most ${MAX_URL_CHARS} characters.`);
  }
  return serialized;
};

const normalizeAuthToken = (changes, currentToken = '') => {
  if (changes?.clearAuthToken !== undefined && typeof changes.clearAuthToken !== 'boolean') {
    throw new WebhookConfigError('Clear auth token flag must be a boolean.');
  }
  if (changes?.clearAuthToken === true) return '';
  if (changes?.authToken === undefined) return currentToken;
  if (typeof changes.authToken !== 'string') {
    throw new WebhookConfigError('Webhook auth token must be a string.');
  }
  const trimmed = changes.authToken.trim();
  if (!trimmed) return currentToken;
  if (trimmed.length > MAX_TOKEN_CHARS) {
    throw new WebhookConfigError(`Webhook auth token must be at most ${MAX_TOKEN_CHARS} characters.`);
  }
  if (!PRINTABLE_ASCII.test(trimmed)) {
    throw new WebhookConfigError('Webhook auth token must contain only printable ASCII characters.');
  }
  return trimmed;
};

const normalizeBoolean = (value, fallback, label) => {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new WebhookConfigError(`${label} must be a boolean.`);
  return value;
};

const normalizeEvents = (value, currentEvents = DEFAULT_EVENTS) => {
  if (value === undefined) return { ...currentEvents };
  if (!isPlainObject(value)) throw new WebhookConfigError('Webhook events must be an object.');
  return {
    completion: normalizeBoolean(value.completion, currentEvents.completion, 'Webhook completion event'),
    error: normalizeBoolean(value.error, currentEvents.error, 'Webhook error event'),
    inputNeeded: normalizeBoolean(value.inputNeeded, currentEvents.inputNeeded, 'Webhook input needed event'),
  };
};

const normalizeConfig = (raw, previous = DEFAULT_WEBHOOK_CONFIG) => {
  if (!isPlainObject(raw)) throw new WebhookConfigError('Webhook configuration must be an object.');
  const enabled = normalizeBoolean(raw.enabled, previous.enabled, 'Webhook enabled');
  const preset = normalizePreset(raw.preset, previous.preset);
  const url = normalizeUrl(raw.url, previous.url);
  const authToken = normalizeAuthToken(raw, previous.authToken);
  const events = normalizeEvents(raw.events, previous.events);
  const includeSessionDetails = normalizeBoolean(
    raw.includeSessionDetails,
    previous.includeSessionDetails,
    'Include session details',
  );

  if (enabled && !url) {
    throw new WebhookConfigError('Webhook URL is required when webhook notifications are enabled.');
  }

  return { enabled, preset, url, authToken, events, includeSessionDetails };
};

export const publicWebhookConfig = (config) => ({
  enabled: config.enabled,
  preset: config.preset,
  url: config.url,
  authTokenConfigured: Boolean(config.authToken),
  events: { ...config.events },
  includeSessionDetails: config.includeSessionDetails,
});

/**
 * Server-local webhook settings stored in `<dataDir>/notifications/webhook.json`
 * with `0600` permissions. Never touches retired `<dataDir>/notifications.json`.
 */
export const createWebhookConfigStore = ({ file }) => {
  const read = async () => {
    let parsed;
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { ...DEFAULT_WEBHOOK_CONFIG, events: { ...DEFAULT_EVENTS } };
      }
      throw new Error('Webhook configuration is invalid');
    }
    try {
      return normalizeConfig(parsed);
    } catch {
      throw new Error('Webhook configuration is invalid');
    }
  };

  const write = (changes) => withCrossProcessLock(`${file}.lock`, async () => {
    if (!isPlainObject(changes)) throw new WebhookConfigError('Webhook configuration update must be an object.');
    const current = await read();
    const next = normalizeConfig(changes, current);
    await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    return next;
  });

  return {
    read,
    write,
    readPublic: async () => publicWebhookConfig(await read()),
    publicConfig: publicWebhookConfig,
  };
};

const normalizeStateEntries = (raw) => {
  const entries = new Map();
  if (!isPlainObject(raw?.notifiedInputSince)) return entries;
  for (const [sessionId, since] of Object.entries(raw.notifiedInputSince)) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) continue;
    if (typeof since !== 'number' || !Number.isFinite(since) || since <= 0) continue;
    entries.set(sessionId, since);
  }
  return entries;
};

const trimStateEntries = (entries) => {
  if (entries.size <= MAX_TRACKED_INPUT_SESSIONS) return entries;
  return new Map([...entries.entries()].slice(-MAX_TRACKED_INPUT_SESSIONS));
};

/**
 * Persists the latest alerted `session.input` `since` identifier per session so
 * server restarts and daemon reconnects never send duplicate input-needed alerts
 * for the same wait, while still alerting on a new wait even if the host clock
 * steps backward.
 */
export const createWebhookStateStore = ({ file }) => {
  const read = async () => {
    try {
      return normalizeStateEntries(JSON.parse(await readFile(file, 'utf8')));
    } catch {
      return new Map();
    }
  };

  const persist = async (entries) => {
    const trimmed = trimStateEntries(entries);
    const body = `${JSON.stringify({ notifiedInputSince: Object.fromEntries(trimmed) }, null, 2)}\n`;
    await writeFileAtomic(file, body, { mode: 0o600 });
    return trimmed;
  };

  const recordInputNotified = (sessionId, since) => withCrossProcessLock(`${file}.lock`, async () => {
    if (typeof sessionId !== 'string' || !sessionId.trim()) return;
    if (typeof since !== 'number' || !Number.isFinite(since) || since <= 0) return;
    const entries = await read();
    if (entries.get(sessionId) === since) return;
    entries.delete(sessionId);
    entries.set(sessionId, since);
    await persist(entries);
  });

  const forgetSession = (sessionId) => withCrossProcessLock(`${file}.lock`, async () => {
    if (typeof sessionId !== 'string' || !sessionId.trim()) return;
    const entries = await read();
    if (!entries.delete(sessionId)) return;
    await persist(entries);
  });

  return { read, recordInputNotified, forgetSession };
};
