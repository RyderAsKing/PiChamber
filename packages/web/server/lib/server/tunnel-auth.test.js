import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { createTunnelAuth } from './tunnel-auth.js';

const SESSION_TTL_MS = 60 * 60_000;
let auth;
let token;
beforeEach(() => {
  vi.useFakeTimers();
  auth = createTunnelAuth({ getPublicUrl: () => 'https://pichamber.example.com' });
  auth.setActiveTunnel({ tunnelId: 't1', publicUrl: 'https://tunnel.example.net', mode: 'managed-remote' });
  ({ token } = auth.issueBootstrapToken({ ttlMs: 60_000, sessionTtlMs: SESSION_TTL_MS }));
});
afterEach(() => { vi.useRealTimers(); });

/** Opens the connect link and returns the outcome, with the cookie it set. */
const connect = (sentToken, { client = '203.0.113.1', socket = '198.51.100.81' } = {}) => {
  let cookie;
  const outcome = auth.exchangeBootstrapToken({
    req: { headers: { 'x-forwarded-for': client, 'x-forwarded-proto': 'https' }, socket: { remoteAddress: socket } },
    res: { setHeader: (_name, value) => { cookie = value; } },
    token: sentToken,
  });
  return { ...outcome, cookie };
};
/** The refusals of `times` wrong guesses, without repeats. `client` may be a function of the attempt. */
const guess = (times, { client, socket } = {}) => [...new Set(Array.from({ length: times }, (_, attempt) => (
  connect('wrong-token', { client: typeof client === 'function' ? client(attempt) : client, socket }).reason
)))];
const rotating = (attempt) => `203.0.113.${attempt + 1}`;
const sessionFor = (cookie) => auth.getTunnelSessionFromRequest({ headers: { cookie: cookie.split(';')[0] } });

test('a connect link signs one browser in, once, until the session or the tunnel ends', () => {
  const { ok, cookie } = connect(token);
  expect(ok).toBe(true);
  for (const attribute of ['HttpOnly', 'SameSite=Lax', 'Secure', 'Max-Age=3600']) expect(cookie).toContain(attribute);
  expect(sessionFor(cookie)).toMatchObject({ tunnelId: 't1' });
  // A broken value is no cookie, whether it stands alone or next to the real one.
  for (const other of ['oc_tunnel_session=made-up', 'oc_tunnel_session=%E0%A4%A', 'theme=%']) expect(sessionFor(other)).toBeNull();
  expect(auth.getTunnelSessionFromRequest({ headers: { cookie: `theme=%; ${cookie.split(';')[0]}; oc_tunnel_session=%` } })).not.toBeNull();
  expect(connect(token)).toMatchObject({ ok: false, reason: 'expired' });

  vi.advanceTimersByTime(SESSION_TTL_MS);
  expect(sessionFor(cookie)).toBeNull();
  expect(auth.listTunnelSessions()).toMatchObject([{ status: 'inactive', inactiveReason: 'expired' }]);

  const second = connect(auth.issueBootstrapToken({ ttlMs: 60_000, sessionTtlMs: SESSION_TTL_MS }).token);
  expect(sessionFor(second.cookie)).not.toBeNull();
  auth.clearActiveTunnel();
  expect(sessionFor(second.cookie)).toBeNull();
});

test.each([
  ['an old link', () => { vi.advanceTimersByTime(60_000); return token; }, 'expired'],
  ['a link replaced by a newer one', () => { auth.issueBootstrapToken({ ttlMs: 60_000, sessionTtlMs: SESSION_TTL_MS }); return token; }, 'invalid-token'],
  ['a link after the tunnel stopped', () => { auth.clearActiveTunnel(); return token; }, 'inactive'],
  ['no token', () => undefined, 'missing-token'],
])('%s does not connect', (_name, prepare, reason) => {
  const sent = prepare();
  expect(connect(sent)).toEqual({ ok: false, reason, cookie: undefined });
});

test('a request without a session gets a 401 that clears the cookie', () => {
  const sent = {};
  const res = {
    setHeader: (_name, value) => { sent.cookie = value; },
    status: (code) => { sent.status = code; return { json: (body) => { sent.body = body; } }; },
  };
  const next = vi.fn();
  auth.requireTunnelSession({ headers: {} }, res, next);
  expect(next).not.toHaveBeenCalled();
  expect(sent).toMatchObject({ status: 401, body: { tunnelLocked: true }, cookie: expect.stringContaining('Max-Age=0') });
});

test('one client gets 20 guesses, then a lockout that ends, and other clients are not held up', () => {
  const client = '198.51.100.82';
  expect(guess(20, { client })).toEqual(['invalid-token']);
  expect(connect(token, { client })).toMatchObject({ ok: false, reason: 'rate-limited', retryAfter: 600 });
  expect(guess(1, { client: '198.51.100.83', socket: '192.0.2.22' })).toEqual(['invalid-token']);
  vi.advanceTimersByTime(10 * 60_000 + 1);
  expect(guess(1, { client })).toEqual(['expired']);
});

test('changing the forwarded address does not get past 100 guesses from one socket', () => {
  expect(guess(100, { client: rotating })).toEqual(['invalid-token']);
  expect(guess(1, { client: '203.0.113.250' })).toEqual(['rate-limited']);
});

test('a sign-in through the same socket does not forgive another client\'s guesses', () => {
  expect(guess(90, { client: rotating })).toEqual(['invalid-token']);
  expect(connect(token, { client: '198.51.100.210' }).ok).toBe(true);
  expect(guess(10, { client: (attempt) => rotating(attempt + 200) })).toEqual(['expired']);
  expect(guess(1, { client: '203.0.113.220' })).toEqual(['rate-limited']);
});

test('a sign-in forgives that client\'s own failed guesses', () => {
  const client = '198.51.100.211';
  guess(3, { client });
  expect(connect(token, { client }).ok).toBe(true);
  expect(guess(20, { client })).toEqual(['expired']);
  expect(guess(1, { client })).toEqual(['rate-limited']);
});

test.each([
  ['tunnel.example.net', '127.0.0.1', 'tunnel'],
  // The operator's own reverse proxy, still behind the UI password.
  ['pichamber.example.com', '127.0.0.1', 'local'],
  ['other.example.org', '127.0.0.1', 'unknown-public'],
  ['localhost:3000', '127.0.0.1', 'local'],
  ['192.168.1.20:3000', '::ffff:192.168.1.30', 'local'],
  ['[::1]', 'fd00::1', 'local'],
  // A local name in the Host header does not make a public caller local.
  ['localhost:3000', '203.0.113.9', 'unknown-public'],
  ['172.32.0.1', '127.0.0.1', 'unknown-public'],
])('a request for %s from %s is %s while a tunnel runs', (host, remoteAddress, scope) => {
  expect(auth.classifyRequestScope({ headers: { host }, socket: { remoteAddress } })).toBe(scope);
});
