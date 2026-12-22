import http from 'node:http';

import express from 'express';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { afterTest, request } from '../http.test-kit.js';
import { createRequestSecurityRuntime } from '../security/request-security.js';
import { createServerBrowserRuntime } from './runtime.js';

/** The routes and viewer socket over `browser`, with the server's real origin checks. */
const start = async (browser = {}, options = {}) => {
  const app = express();
  const server = http.createServer(app);
  const security = createRequestSecurityRuntime();
  const runtime = createServerBrowserRuntime({
    app,
    server,
    express,
    uiAuthController: null,
    isRequestOriginAllowed: security.isRequestOriginAllowed,
    isCrossSiteRequest: security.isCrossSiteRequest,
    rejectWebSocketUpgrade: (socket, status) => socket.end(`HTTP/1.1 ${status} Refused\r\n\r\n`),
    browser: { status: () => ({ available: false }), shutdown: async () => {}, ...browser },
    ...options,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  afterTest(async () => {
    await runtime.shutdown();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
};

/** How a viewer's socket ends: the refused upgrade's status, or the code it closed with. */
const connect = (base, { tab = 't1', origin = base } = {}) => new Promise((resolve) => {
  const socket = new WebSocket(`${base.replace('http', 'ws')}/api/server-browser/ws?tab=${encodeURIComponent(tab)}`, { headers: { origin } });
  const messages = [];
  socket.on('message', (data) => messages.push(JSON.parse(data)));
  socket.on('unexpected-response', (_req, res) => resolve({ refused: res.statusCode }));
  socket.on('close', (code) => resolve({ code, messages }));
  socket.on('error', () => {});
});

const signedIn = (principal) => ({ enabled: true, ensureSessionToken: async () => principal });
const gone = async () => { throw Object.assign(new Error('gone'), { pageClosed: true }); };
const broken = async () => { throw Object.assign(new Error('no Chrome'), { status: { problem: { kind: 'missing' } } }); };

it.each([
  ['another site while sign-in is off', { origin: 'https://evil.example.com' }, {}, { refused: 403 }],
  ['another site with a session', { origin: 'https://evil.example.com' }, { uiAuthController: signedIn({ id: 'p' }) }, { refused: 403 }],
  ['someone not signed in', {}, { uiAuthController: signedIn(null) }, { refused: 401 }],
  ['a bad tab key', { tab: '../x' }, {}, { code: 4004, messages: [] }],
  ['a page that closed', {}, { openTab: gone }, { code: 4005, messages: [] }],
  ['a missing Chrome', {}, { openTab: broken }, { code: 4003, messages: [{ type: 'unavailable', status: { problem: { kind: 'missing' } } }] }],
])('turns a viewer away for %s', async (_name, viewer, { openTab = gone, ...options }, expected) => {
  expect(await connect(await start({ openTab }, options), viewer)).toEqual(expected);
});

it('drops a viewer whose session was revoked while it connected', async () => {
  let opened = 0;
  const base = await start({ openTab: async () => { opened += 1; return gone(); } }, {
    uiAuthController: signedIn({ id: 'p' }),
    liveRevocation: { getGeneration: () => 1, trackLiveConnection: ({ close }) => { close(); return { active: false, end: () => {} }; } },
  });
  const outcome = await new Promise((resolve) => {
    http.get(`${base}/api/server-browser/ws?tab=t1`, { headers: { connection: 'Upgrade', upgrade: 'websocket', origin: base } }).on('error', ({ code }) => resolve(code));
  });
  expect([outcome, opened]).toEqual(['ECONNRESET', 0]);
});

it.each([
  ['DELETE', '/tabs/bad%20key', 400],
  ['GET', '/downloads/missing', 404],
  ['POST', '/downloads/missing/save-to-server', 404],
])('answers %s %s with %i', async (method, address, status) => {
  const base = await start({ getDownload: () => null, saveDownloadToServer: async () => null });
  expect((await request(`${base}/api/server-browser${address}`, { method })).status).toBe(status);
});

it('applies messages in order, but a dialog answer at once: the click that opened it waits for it', async () => {
  const applied = [];
  let answered;
  const tab = {
    attachViewer: () => () => {},
    handleMouse: ({ action }) => { applied.push(action); return new Promise((resolve) => { answered = resolve; }); },
    insertText: async (text) => { applied.push(text); },
    respondDialog: async ({ accept }) => { applied.push(accept); answered(); },
  };
  const base = await start({ openTab: async () => tab, downloadMessages: () => [] });
  const socket = new WebSocket(`${base.replace('http', 'ws')}/api/server-browser/ws?tab=t1`);
  await new Promise((resolve) => socket.once('open', resolve));
  for (const message of [{ type: 'mouse', action: 'up' }, { type: 'text', text: 'typed' }]) socket.send(JSON.stringify(message));
  await vi.waitFor(() => expect(applied).toEqual(['up']));
  socket.send(JSON.stringify({ type: 'dialog', accept: true }));
  await vi.waitFor(() => expect(applied).toEqual(['up', true, 'typed']));
  socket.close();
});
