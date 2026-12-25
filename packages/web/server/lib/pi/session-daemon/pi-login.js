// Signing in to a model provider. Pi asks its questions one at a time while
// the attempt runs, and the browser polls the attempt and answers them.
import { randomUUID } from 'node:crypto';

import { invalidArgument, isId, SessionDaemonProtocolError } from './ipc-protocol.js';

const ATTEMPT_TIMEOUT_MS = 10 * 60_000;
/** How long a finished attempt can still be read. */
const RESULT_RETENTION_MS = 5 * 60_000;
const MAX_ANSWER_CHARS = 16_384;
const PROMPT_TYPES = ['text', 'secret', 'select', 'manual_code'];

const authRequired = (message) => new SessionDaemonProtocolError('PROVIDER_AUTH_REQUIRED', message);
const pick = (source, fields) => Object.fromEntries(fields.filter((field) => source[field] !== undefined).map((field) => [field, source[field]]));

/**
 * Pi's reason a login failed, which says what to fix. A callback URL in it
 * loses its query, which can hold the authorization code.
 */
const describeError = (error) => {
  const messages = [];
  for (let current = error; current && messages.length < 3; current = current.cause) messages.push(current.message?.trim());
  return messages.filter(Boolean).join(': ')
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S*/gi, '$1')
    .replace(/\s+/g, ' ')
    .slice(0, 500) || undefined;
};

const project = ({ id, providerId, state, prompt, authUrl, deviceCode, error }) => ({ login: { id, providerId, state, prompt, authUrl, deviceCode, error } });

export const createPiLogin = ({ residency }) => {
  const attempts = new Map();

  const runtimeWith = async (providerId) => {
    if (!isId(providerId, 256)) throw invalidArgument('The requested provider is invalid.');
    const runtime = await residency.runtimeFor();
    if (!runtime.session.modelRuntime.getProvider(providerId)) {
      throw new SessionDaemonProtocolError('PROVIDER_NOT_FOUND', 'The requested provider is unavailable.');
    }
    return runtime;
  };
  const find = ({ providerId, loginId }) => {
    const attempt = attempts.get(loginId);
    if (attempt?.providerId !== providerId) throw authRequired('The provider login attempt is unavailable.');
    return attempt;
  };

  /** What Pi's login flow calls: `prompt` to ask, `notify` to show where to sign in. */
  const interactionFor = (attempt, apiKey) => ({
    signal: attempt.controller.signal,
    async prompt(prompt) {
      if (apiKey !== undefined) return apiKey;
      if (!PROMPT_TYPES.includes(prompt?.type)) throw new Error('Unsupported provider login prompt.');
      attempt.prompt = {
        ...pick(prompt, ['type', 'message', 'placeholder']),
        ...(prompt.options ? { options: prompt.options.map((option) => pick(option, ['id', 'label', 'description'])) } : {}),
      };
      return new Promise((resolve, reject) => {
        attempt.answer = resolve;
        attempt.controller.signal.addEventListener('abort', () => reject(new Error('Provider login cancelled.')), { once: true });
      });
    },
    notify(event) {
      if (event.type === 'auth_url') attempt.authUrl = pick(event, ['url', 'instructions']);
      if (event.type === 'device_code') {
        attempt.deviceCode = pick(event, ['userCode', 'verificationUri', 'intervalSeconds', 'expiresInSeconds']);
      }
    },
  });

  return {
    async status({ providerId }) {
      const { session: { modelRuntime } } = await runtimeWith(providerId);
      return { providerId, authenticated: modelRuntime.getProviderAuthStatus(providerId)?.configured === true };
    },
    async start({ providerId, type, apiKey }) {
      if (typeof providerId !== 'string' || !['api_key', 'oauth'].includes(type) || (apiKey !== undefined && !isId(apiKey, MAX_ANSWER_CHARS))) {
        throw invalidArgument('The provider login request is invalid.');
      }
      if (type === 'api_key' && !apiKey) throw invalidArgument('The provider API key is required.');
      const { session: { modelRuntime }, services } = await runtimeWith(providerId);
      const attempt = { id: randomUUID(), providerId, state: 'pending', controller: new AbortController() };
      attempts.set(attempt.id, attempt);
      attempt.expiry = setTimeout(() => {
        attempt.controller.abort();
        attempts.delete(attempt.id);
      }, ATTEMPT_TIMEOUT_MS).unref();
      const finish = (state, error) => {
        clearTimeout(attempt.expiry);
        Object.assign(attempt, { state, error, prompt: undefined, answer: undefined });
        setTimeout(() => attempts.delete(attempt.id), RESULT_RETENTION_MS).unref();
      };
      // Sign in with ChatGPT asks for an id of this installation; Pi's CLI
      // gives the same one.
      const options = { getDeviceId: () => services.settingsManager.getOrCreateDeviceId() };
      void modelRuntime.login(providerId, type, interactionFor(attempt, type === 'api_key' ? apiKey : undefined), options).then(
        () => finish('complete'),
        (error) => finish('failed', { code: 'PROVIDER_AUTH_REQUIRED', message: describeError(error) }),
      );
      return project(attempt);
    },
    respond(payload) {
      if (typeof payload.providerId !== 'string' || typeof payload.loginId !== 'string'
        || typeof payload.value !== 'string' || payload.value.length > MAX_ANSWER_CHARS) {
        throw invalidArgument('The provider login response is invalid.');
      }
      const attempt = find(payload);
      const { answer } = attempt;
      if (!answer) throw authRequired('The provider login is not awaiting input.');
      Object.assign(attempt, { prompt: undefined, answer: undefined });
      answer(payload.value);
      return project(attempt);
    },
    readAttempt(payload) {
      if (typeof payload.providerId !== 'string' || typeof payload.loginId !== 'string') {
        throw invalidArgument('The provider login identifier is invalid.');
      }
      return project(find(payload));
    },
    async logout({ providerId }) {
      const { session: { modelRuntime } } = await runtimeWith(providerId);
      await modelRuntime.logout(providerId);
      return { providerId, authenticated: false };
    },
    cancelAll() {
      for (const { controller, expiry } of attempts.values()) {
        controller.abort();
        clearTimeout(expiry);
      }
      attempts.clear();
    },
  };
};
