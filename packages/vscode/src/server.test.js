import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createServerFinder, SetupError } from './server.js';

const PAGE = '<head><meta content="PiChamber for VS Code"></head>';
const OLD = '<head><title>PiChamber</title></head>';

/** Servers by port with the page each has, and what the command line tool answers. */
const setUp = ({ servers = {}, running = [], cliInstalled = true, serve } = {}) => {
  const ran = [];
  const finder = createServerFinder({
    cli: async ([command]) => {
      ran.push(command);
      if (!cliInstalled) return null;
      if (command === 'status') return { instances: running.map((port) => ({ port })) };
      Object.assign(servers, serve);
      return { port: Number(Object.keys(serve)[0]) };
    },
    request: async (url) => {
      const page = servers[new URL(url).port];
      if (page === undefined) throw new TypeError('fetch failed');
      return new Response(page);
    },
  });
  return { ...finder, ran };
};

test('uses the running server, so that its sessions are shared', async () => {
  const { findServer, ran } = setUp({ servers: { 3001: PAGE }, running: [3000, 3001] });
  assert.deepEqual(await findServer(''), { url: 'http://127.0.0.1:3001', html: PAGE });
  assert.deepEqual(ran, ['status']);
});

test('starts a server when none runs', async () => {
  const { findServer, ran } = setUp({ serve: { 3000: PAGE } });
  assert.equal((await findServer('')).url, 'http://127.0.0.1:3000');
  assert.deepEqual(ran, ['status', 'serve']);
});

test('uses the desktop app when only that is installed', async () => {
  const { findServer } = setUp({ cliInstalled: false, servers: { 57123: PAGE } });
  assert.equal((await findServer('')).url, 'http://127.0.0.1:57123');
});

test('asks only the server in the settings', async () => {
  const { findServer, ran } = setUp({ servers: { 3000: PAGE, 4000: PAGE }, running: [3000] });
  assert.equal((await findServer('http://localhost:4000/some/page')).url, 'http://localhost:4000');
  assert.deepEqual(ran, []);
});

for (const [name, setup, setting, message] of [
  ['nothing is installed', { cliInstalled: false }, '', /npm install -g/],
  ['another program has the port of the desktop app', { cliInstalled: false, servers: { 57123: OLD } }, '', /npm install -g/],
  ['the running server is too old', { servers: { 3000: OLD }, running: [3000] }, '', /too old/],
  ['the server in the settings is off', {}, 'http://localhost:4000', /localhost:4000 does not answer/],
  ['the setting is no web address', {}, 'localhost:4000', /not a web address/],
]) {
  test(`says what to do when ${name}`, async () => {
    const { findServer } = setUp(setup);
    await assert.rejects(findServer(setting), { constructor: SetupError, message });
  });
}

test('signs in with the password for a token, and says when the password was wrong', async () => {
  const { isSignedIn, signIn } = createServerFinder({
    request: async (_url, { method, headers, body }) => {
      if (method !== 'POST') return new Response(null, { status: headers.Authorization === 'Bearer token-1' ? 200 : 401 });
      return JSON.parse(body).password === 'right' ? Response.json({ clientToken: 'token-1' }) : new Response(null, { status: 401 });
    },
  });
  const device = { deviceId: 'machine', label: 'VS Code' };
  assert.equal(await isSignedIn('http://localhost:3000', undefined), false);
  assert.equal(await signIn('http://localhost:3000', 'wrong', device), null);
  assert.equal(await isSignedIn('http://localhost:3000', await signIn('http://localhost:3000', 'right', device)), true);
});

test('stops asking for the password once the server refuses more attempts', async () => {
  const { signIn } = createServerFinder({ request: async () => new Response(null, { status: 429 }) });
  await assert.rejects(signIn('http://localhost:3000', 'x', { deviceId: 'machine', label: 'VS Code' }), /Too many attempts/);
});
