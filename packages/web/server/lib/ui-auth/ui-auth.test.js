import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRevocationCoordinator } from '../client-auth/principal-tracker.js';
import { createRemoteClientAuthRuntime } from '../client-auth/remote-clients.js';
import { getOrCreateJwtSecret } from './jwt-secret.js';
import { createCliToken } from './local-cli-auth.js';
import { resolveUiAuthStartupCredentials } from './startup-credentials.js';
import { createUiAuth } from './ui-auth.js';
import { createUiPasswordVerifier } from './ui-password-verifier.js';

const PASSWORD = 'correct-horse-battery';
let dataDir;
let running = [];
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-ui-auth-'));
  vi.stubEnv('PICHAMBER_DATA_DIR', dataDir);
});
afterEach(() => {
  for (const auth of running.splice(0)) auth.dispose();
  vi.unstubAllEnvs();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const response = () => {
  const headers = new Map();
  const res = Object.assign(new EventEmitter(), { statusCode: 200, body: null, destroyed: false, writableEnded: false });
  return Object.assign(res, {
    status: (code) => { res.statusCode = code; return res; },
    json: (body) => { res.body = body; return res; },
    setHeader: (name, value) => { headers.set(name.toLowerCase(), value); return res; },
    getHeader: (name) => headers.get(name.toLowerCase()),
    destroy: () => { res.destroyed = true; },
  });
};
const request = (url, headers = {}, { method = 'GET', body, socket } = {}) => ({ method, url, path: url.split('?')[0], headers, body, socket });
const socketTo = (url, headers = {}) => request(url, { connection: 'Upgrade', upgrade: 'websocket', ...headers });
const bearer = (token) => ({ authorization: `Bearer ${token}` });

/** The real sign-in, with a real store of paired devices, as one server start sees them. */
const start = (options = { password: PASSWORD }) => {
  const devices = createRemoteClientAuthRuntime({ storePath: path.join(dataDir, 'remote-clients.json') });
  const auth = createUiAuth({ clientAuthController: devices, ...options });
  running.push(auth);
  /** What a request gets past `guard`: 'ok', or its refusal. */
  const ask = async (req, guard = auth.requireAuth) => {
    const res = response();
    let passed = false;
    await guard(req, res, () => { passed = true; });
    return passed ? 'ok' : res.statusCode;
  };
  const login = async (password, { from = '127.0.0.1', forwardedFor, ...body } = {}) => {
    const res = response();
    await auth.handleSessionCreate(request('/auth/session', forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}, { method: 'POST', body: { password, ...body }, socket: { remoteAddress: from } }), res);
    return res;
  };
  return {
    auth,
    devices,
    ask,
    login,
    signIn: async () => ({ cookie: String((await login(options.password)).getHeader('set-cookie')).split(';', 1)[0] }),
    pair: async (label) => {
      const { token, client } = await devices.createClient({ label });
      return { token, id: client.id, principal: `client:${client.id}` };
    },
    urlToken: async (headers, socket) => {
      const res = response();
      await auth.handleUrlAuthToken(request('/auth/url-token', { accept: 'application/json', ...headers }, { method: 'POST', socket }), res);
      return res;
    },
    /** Who a socket upgrade belongs to, or null. */
    who: (req) => auth.ensureSessionToken(req, response()),
  };
};
const withToken = (url, token) => `${url}${url.includes('?') ? '&' : '?'}oc_url_token=${encodeURIComponent(token)}`;

describe('paired devices', () => {
  it('use the server like a signed-in browser, except to manage sign-in', async () => {
    const { auth, ask, pair, who, signIn } = start();
    const phone = await pair('Phone');
    const req = request('/api/client-auth/clients', bearer(phone.token));
    expect([await ask(req), await who(req)]).toEqual(['ok', phone.principal]);
    expect(await auth.resolveAuthContext(req, response(), { allowUrlToken: false })).toMatchObject({ type: 'client', clientId: phone.id, token: phone.principal });
    const status = response();
    await auth.handleSessionStatus(req, status);
    expect(status.body).toEqual({ authenticated: true, scope: 'client' });
    expect(await ask(req, auth.requireSessionAuth)).toBe(401);
    expect(await ask(request('/api/client-auth/clients', await signIn()), auth.requireSessionAuth)).toBe('ok');
    expect(await ask(request('/api/client-auth/clients', bearer('made-up')))).toBe(401);
  });

  it('get a token with the desktop app\'s sign-in, for as long as that lasts', async () => {
    const { login, devices } = start({ password: PASSWORD, sessionTtlMs: 123_000 });
    const before = Date.now();
    const { body } = await login(PASSWORD, { issueClientToken: true, clientLabel: 'PiChamber Desktop' });
    expect(await devices.authenticateBearerToken(body.clientToken)).toMatchObject({ ok: true });
    const [client] = await devices.listClients();
    expect(client.label).toBe('PiChamber Desktop');
    expect(Math.abs(Date.parse(client.expiresAt) - before - 123_000)).toBeLessThan(1_500);
  });
});

describe('tokens for addresses that cannot carry a header', () => {
  const SOCKETS = ['/api/terminal/ws', '/api/stt/ws', '/api/server-browser/ws?tab=t', '/api/lsp/ws'];

  it('open the event stream, the sockets, and raw files, to read only', async () => {
    const { ask, pair, urlToken, who, auth } = start();
    const phone = await pair('Phone');
    const minted = await urlToken(bearer(phone.token));
    expect(minted.body).toEqual({ token: expect.stringMatching(/^oc_url_/), expiresAt: expect.any(Number), expiresInMs: 60_000 });
    expect(minted.body.expiresAt).toBeGreaterThan(Date.now());
    expect(minted.getHeader('cache-control')).toBe('no-store');
    const { token } = minted.body;

    const events = request(withToken('/api/pi/events', token));
    expect([await ask(events), await who(events)]).toEqual(['ok', phone.principal]);
    expect(await auth.resolveAuthContext(events, response(), { allowUrlToken: false })).toBeNull();
    for (const url of SOCKETS) expect([url, await who(socketTo(withToken(url, token)))]).toEqual([url, phone.principal]);
    // <img> and <iframe> cannot send a header.
    expect(await ask(request(withToken('/api/fs/raw?path=%2Ftmp%2Freport.pdf', token)))).toBe('ok');

    expect(await who(socketTo(withToken('/api/not-allowed/ws', token)))).toBeNull();
    // Served HTML runs scripts that could read the token from their own address.
    for (const url of ['/api/config/settings', '/api/fs/serve/tmp/site/index.html', '/api/fs/raw-other']) {
      expect([url, await ask(request(withToken(url, token)))]).toEqual([url, 401]);
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect([method, await ask(request(withToken('/api/fs/raw?path=%2Ftmp%2Fimage.png', token), {}, { method }))]).toEqual([method, 401]);
    }
    // The device's own token never works from an address.
    expect(await ask(request(`/api/pi/events?oc_client_token=${phone.token}`))).toBe(401);
    expect(await ask(request(withToken('/api/pi/events', phone.token)))).toBe(401);
  });

  it('open the pages of one project with a pass of their own, to read only', async () => {
    const { ask, pair, devices, auth, urlToken } = start();
    const phone = await pair('Phone');
    const passFor = async (directory, headers = bearer(phone.token)) => {
      const res = response();
      await auth.handlePagePass(request('/auth/page-pass', { accept: 'application/json', ...headers }, { method: 'POST', body: { directory } }), res);
      return res;
    };
    expect([(await passFor('/repo', {})).statusCode, (await passFor(undefined)).statusCode]).toEqual([401, 400]);
    const { body: { pass }, getHeader } = await passFor('/repo');
    expect(getHeader('cache-control')).toBe('no-store');
    const project = (directory) => Buffer.from(directory).toString('base64url');
    const own = `/api/fs/serve/${project('/repo')}.${pass}`;
    expect(await ask(request(`${own}/site/index.html?version=1`))).toBe('ok');
    expect(await ask(request(`${own}/site/app.js`))).toBe('ok');

    const other = `/api/fs/serve/${project('/other')}`;
    // The last one names /repo once its `..` steps are taken, but the route reads it as /other.
    for (const url of [`${other}.${pass}/index.html`, `${other}/index.html`, `${other}/a%2Fb/../../${project('/repo')}.${pass}/..%2F..%2Fsecret`,
      withToken('/api/fs/raw?path=%2Frepo%2Fa.png', pass), withToken('/api/fs/raw?path=%2Frepo%2Fa.png', `oc_url_${Buffer.from(pass, 'base64url')}`),
      `${own.replace(pass, Buffer.from((await urlToken(bearer(phone.token))).body.token.slice('oc_url_'.length)).toString('base64url'))}/index.html`]) {
      expect([url, await ask(request(url))]).toEqual([url, 401]);
    }
    expect(await ask(request(`${own}/index.html`, {}, { method: 'POST' }))).toBe(401);
    await devices.revokeClient(phone.id);
    expect(await ask(request(`${own}/site/index.html`))).toBe(401);
  });

  it('outlive a restart, but not the device they were made for', async () => {
    const before = start();
    const phone = await before.pair('Phone');
    const { token } = (await before.urlToken(bearer(phone.token))).body;
    before.auth.dispose();
    const { ask, who, devices } = start();
    for (const url of SOCKETS) expect(await who(socketTo(withToken(url, token)))).toBe(phone.principal);
    await devices.revokeClient(phone.id);
    for (const url of SOCKETS) expect(await who(socketTo(withToken(url, token)))).toBeNull();
    expect(await ask(request(withToken('/api/pi/events', token)))).toBe(401);
  });
});

describe('live connections', () => {
  const EVENTS = '/api/pi/events';
  /** A server that tracks open connections, and a stream opened on it. */
  const startTracked = () => {
    const liveRevocation = createRevocationCoordinator({ listRevokedClientIds: async () => [] });
    const server = start({ password: PASSWORD, liveRevocation });
    const open = async (headers, url = EVENTS) => {
      const res = response();
      await server.auth.requireAuth(request(url, headers), res, () => {});
      return res;
    };
    return { ...server, liveRevocation, open };
  };

  it('of a revoked device close at once, and only those', async () => {
    const { liveRevocation, open, pair, devices, ask } = startTracked();
    const [phone, tablet] = [await pair('Phone'), await pair('Tablet')];
    const [phoneStream, tabletStream] = [await open(bearer(phone.token)), await open(bearer(tablet.token))];
    await devices.revokeClient(phone.id);
    expect(liveRevocation.clientRevoked(phone.id)).toBe(1);
    expect([phoneStream.destroyed, tabletStream.destroyed]).toEqual([true, false]);
    expect(await ask(request(EVENTS, bearer(phone.token)))).toBe(401);
  });

  it('all close when signing out everywhere, and old sessions stop working', async () => {
    const { auth, open, signIn, ask } = startTracked();
    const session = await signIn();
    const stream = await open(session);
    const reset = response();
    const req = request('/auth/reset', session, { method: 'POST' });
    await auth.requireSessionAuth(req, reset, () => {});
    await auth.handleResetAuth(req, reset);
    expect(reset.body.signedOutEverywhere).toBe(true);
    expect(stream.destroyed).toBe(true);
    expect(await ask(request(EVENTS, session))).toBe(401);
  });

  it('stay when signing out everywhere cannot work, because the secret is fixed', async () => {
    vi.stubEnv('PICHAMBER_JWT_SECRET', 'env-secret-for-test');
    const { auth, open, signIn } = startTracked();
    const stream = await open(await signIn());
    const res = response();
    await auth.handleResetAuth(request('/auth/reset', {}, { method: 'POST' }), res);
    expect([res.statusCode, res.body.error, stream.destroyed]).toEqual([400, expect.stringMatching(/PICHAMBER_JWT_SECRET/), false]);
  });

  it('do not open when everyone is signed out during the check; reads of files are not connections', async () => {
    const { liveRevocation, open, signIn } = startTracked();
    const session = await signIn();
    const file = await open(session, '/api/fs/raw?path=%2Ftmp%2Freport.pdf');
    const opening = open(session);
    expect(liveRevocation.revokeAllLive()).toBe(0);
    expect([file.destroyed, (await opening).destroyed]).toEqual([false, true]);
  });
});

describe('guessing the password', () => {
  const PER_CLIENT = 10;
  const PER_SOCKET = PER_CLIENT * 5;
  /** Statuses of `count` wrong guesses, each from `forwardedFor(index)`. */
  const guess = async (login, count, forwardedFor, from = '198.51.100.71') => {
    const statuses = new Set();
    for (let index = 0; index < count; index += 1) statuses.add((await login('wrong', { forwardedFor: forwardedFor(index), from })).statusCode);
    return [...statuses];
  };
  const anyone = (index) => `203.0.113.${index + 1}`;
  const me = () => '198.51.100.201';

  it('locks one client out, and leaves other connections alone', async () => {
    const { login } = start();
    expect(await guess(login, PER_CLIENT, me)).toEqual([401]);
    const locked = await login('wrong', { forwardedFor: me(), from: '198.51.100.71' });
    expect([locked.statusCode, locked.body.retryAfter > 0]).toEqual([429, true]);
    expect(await guess(login, 1, () => '198.51.100.73', '192.0.2.12')).toEqual([401]);
  });

  it('locks a connection out that claims a new address each time, even after one good sign-in', async () => {
    const { login } = start();
    expect(await guess(login, PER_SOCKET - 5, anyone)).toEqual([401]);
    expect((await login(PASSWORD, { forwardedFor: '198.51.100.200', from: '198.51.100.71' })).statusCode).toBe(200);
    const next = await login('wrong', { forwardedFor: '203.0.113.210', from: '198.51.100.71' });
    expect([next.statusCode, next.getHeader('x-ratelimit-remaining')]).toEqual([401, 5]);
    expect(await guess(login, 4, (index) => `203.0.113.${220 + index}`)).toEqual([401]);
    expect(await guess(login, 1, () => '203.0.113.230')).toEqual([429]);
  });

  it('forgives a client\'s own earlier mistakes once it signs in', async () => {
    const { login } = start();
    await guess(login, 3, me);
    expect((await login(PASSWORD, { forwardedFor: me(), from: '198.51.100.71' })).statusCode).toBe(200);
    expect(await guess(login, PER_CLIENT, me)).toEqual([401]);
    expect(await guess(login, 1, me)).toEqual([429]);
  });
});

describe('starting from a password verifier', () => {
  it('checks the password, and gives way to one in plain text', async () => {
    const passwordVerifier = createUiPasswordVerifier('verifier-pass');
    const statuses = async (options, passwords) => {
      const { login } = start(options);
      return Promise.all(passwords.map(async (password) => (await login(password)).statusCode));
    };
    expect(await statuses({ passwordVerifier }, ['verifier-pass', 'other'])).toEqual([200, 401]);
    expect(await statuses({ password: 'plain-wins', passwordVerifier }, ['plain-wins', 'verifier-pass'])).toEqual([200, 401]);
  });

  it('keeps the passkeys made under the plain-text password', () => {
    const binding = (options) => {
      start(options).auth.handlePasskeyStatus(request('/', { host: 'localhost' }), response());
      return JSON.parse(fs.readFileSync(path.join(dataDir, 'ui-passkeys.json'), 'utf8')).passwordBinding;
    };
    const plain = binding({ password: PASSWORD });
    expect(binding({ passwordVerifier: createUiPasswordVerifier(PASSWORD, { bindingSecret: getOrCreateJwtSecret() }) })).toBe(plain);
    expect(binding({ password: 'another' })).not.toBe(plain);
  });

  it('never starts open when the verifier is broken, and takes the secrets out of the environment', () => {
    expect(() => createUiAuth({ passwordVerifier: 'scrypt1$broken' })).toThrow(/not valid/);
    const broken = { PICHAMBER_UI_PASSWORD_VERIFIER: 'garbage', PICHAMBER_CLI_TOKEN: 'oc_cli_x' };
    expect(() => resolveUiAuthStartupCredentials({}, broken)).toThrow(/refusing to start without UI authentication/);
    const passwordVerifier = createUiPasswordVerifier('env-pass');
    const good = { PICHAMBER_UI_PASSWORD_VERIFIER: passwordVerifier, PICHAMBER_CLI_TOKEN: 'oc_cli_token' };
    expect(resolveUiAuthStartupCredentials({}, good)).toEqual({ password: null, passwordVerifier, cliToken: 'oc_cli_token', uiAuthConfigured: true });
    expect([broken, good]).toEqual([{}, {}]);
  });
});

describe('the command line\'s own token', () => {
  const fromCli = (token, { remote = '127.0.0.1', local = remote, host = '127.0.0.1:3000', headers = {} } = {}) => (
    request('/api/pichamber/tailscale/status', { host, ...bearer(token), ...headers }, { socket: { remoteAddress: remote, localAddress: local } })
  );
  const proxied = (header) => [`through a proxy that sends ${header}`, { headers: { [header]: 'x' } }, 401];

  it.each([
    ['on this machine', {}, 'ok'],
    ['over IPv6', { remote: '::1', host: '[::1]:3000' }, 'ok'],
    ['over IPv4 written as IPv6', { remote: '::ffff:127.0.0.1', local: '127.0.0.1', host: 'localhost:3000' }, 'ok'],
    ['at this machine\'s own LAN address', { remote: '192.168.1.5', host: '192.168.1.5:3000' }, 'ok'],
    ['from another machine', { remote: '192.168.1.20', local: '192.168.1.5', host: '192.168.1.5:3000' }, 401],
    ['from another machine that says it is this one', { remote: '203.0.113.9', local: '10.0.0.2' }, 401],
    ['by a public name', { host: 'box.tailnet.ts.net' }, 401],
    // Tailscale and tunnels arrive from this machine.
    ...['x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-port', 'x-real-ip', 'via', 'cf-connecting-ip', 'tailscale-user-login'].map(proxied),
  ])('%s', async (_where, from, expected) => {
    const cliToken = createCliToken();
    expect(await start({ password: PASSWORD, cliToken }).ask(fromCli(cliToken, from))).toBe(expected);
  });

  it('is one exact token, and nothing made from it works elsewhere', async () => {
    const cliToken = createCliToken();
    const { ask, urlToken, who } = start({ password: PASSWORD, cliToken });
    for (const wrong of [`${cliToken}x`, createCliToken()]) expect(await ask(fromCli(wrong))).toBe(401);
    const local = { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' };
    const { token } = (await urlToken({ host: '127.0.0.1:3000', ...bearer(cliToken) }, local)).body;
    const elsewhere = socketTo(withToken('/api/terminal/ws', token), { host: 'box.tailnet.ts.net' });
    expect(await who({ ...elsewhere, socket: { remoteAddress: '203.0.113.9' } })).toBeNull();
    expect(await start().ask(fromCli(cliToken))).toBe(401);
  });
});
