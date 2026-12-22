import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';

import { LOCAL, capture, recordRun, startServer, useTempDataDir } from '../cli.test-kit.js';
import { EXIT_CODE } from './cli-errors.js';
import { createConnectUrlCommand } from './commands-connect-url.js';

const PORT = 45671;
const PUBLIC = 'https://pichamber.example.com';
const RELAY = 'wss://relay.example.test/ws';

const dataDir = useTempDataDir();
const serveCommand = vi.fn();

/** Runs `pichamber pair`. Nothing listens on the port, so it would start a server. */
const pair = async (options = {}, env = {}) => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  serveCommand.mockReset();
  return capture(() => createConnectUrlCommand({ serveCommand })({ port: PORT, host: LOCAL, ...options }));
};
const linkIn = (text) => {
  const [, encoded] = /pichamber:\/\/connect\?v=2&p=([\w-]+)/.exec(text);
  return JSON.parse(Buffer.from(encoded, 'base64url').toString());
};

const tunnel = (url) => ({ type: 'tunnel', url, priority: 10 });
const lan = (url) => ({ type: 'lan', url, priority: 10 });
const relay = { type: 'relay', relayUrl: RELAY, priority: 30, serverId: expect.any(String), hostEncPubJwk: expect.any(Object) };
const local = lan(`http://${LOCAL}:${PORT}`);

describe('the addresses in the link', () => {
  test.each([
    ['this machine\'s, with nothing configured', {}, {}, {}, null, [local]],
    ['the public URL instead of a loopback one', {}, { PICHAMBER_PUBLIC_URL: PUBLIC }, {}, PUBLIC, [tunnel(PUBLIC)]],
    ['the public URL, then one other devices can reach', { host: 'http://192.168.1.20:3000', publicUrl: PUBLIC }, {}, {},
      PUBLIC, [tunnel(PUBLIC), lan('http://192.168.1.20:3000')]],
    ['the public URL only, in a container', { host: '0.0.0.0' }, { PICHAMBER_PUBLIC_URL: PUBLIC, PICHAMBER_DEPLOYMENT_KIND: 'docker' }, {},
      PUBLIC, [tunnel(PUBLIC)]],
    // As restart does.
    ['the public URL the server was started with, before the environment\'s', {}, { PICHAMBER_PUBLIC_URL: 'https://other.example.com' },
      { publicUrl: PUBLIC }, PUBLIC, [tunnel(PUBLIC)]],
    ['the host the server was started with', { host: undefined }, {}, { host: '192.168.1.20' }, null, [lan(`http://192.168.1.20:${PORT}`)]],
    ['only the one in --server', { server: 'https://other.example.com' }, { PICHAMBER_PUBLIC_URL: PUBLIC }, {}, null, [tunnel('https://other.example.com')]],
    ['the relay last, when asked for', { relay: true }, { PICHAMBER_RELAY_URL: RELAY }, {}, null, [local, relay]],
    ['no relay with a broken relay URL', {}, { PICHAMBER_RELAY_URL: 'https://relay.example.test/ws' }, {}, null, [local]],
  ])('%s', async (_name, options, env, run, publicUrl, candidates) => {
    if (Object.keys(run).length > 0) await recordRun(PORT, run);
    const { stdout } = await pair({ json: true, ...options }, env);
    const body = JSON.parse(stdout);
    expect(body).toMatchObject({ publicUrl, candidates, autoStarted: true });
    expect(body.candidates).toHaveLength(candidates.length);
    expect(linkIn(body.connectUrl)).toMatchObject({ v: 2, pairingId: body.pairingId, secret: expect.any(String), candidates });
    // Relay keys are made only for a relay.
    expect(fs.existsSync(path.join(dataDir(), 'relay-identity.json'))).toBe(candidates.includes(relay));
  });
});

test.each([
  ['a relay without a relay URL', { relay: true }, {}, 'PICHAMBER_RELAY_URL'],
  ['an unusable public URL', {}, { PICHAMBER_PUBLIC_URL: 'https://example.com/pichamber' }, 'PICHAMBER_PUBLIC_URL'],
  ['an unusable --server', { server: 'ftp://example.com' }, {}, '--server'],
  ['--public without --tailscale', { public: true }, {}, '--tailscale'],
])('refuses %s in every output mode', async (_name, options, env, message) => {
  for (const mode of [{}, { json: true }, { quiet: true }]) {
    const { error, stdout } = await pair({ ...options, ...mode }, env);
    expect(error).toMatchObject({ exitCode: EXIT_CODE.USAGE_ERROR, message: expect.stringContaining(message) });
    expect(stdout).toBe('');
  }
});

test.each([
  ['a loopback-only server', {}, {}, 'Restart with --lan'],
  ['a container without a public URL', { host: '0.0.0.0' }, { PICHAMBER_DEPLOYMENT_KIND: 'docker' }, 'Set PICHAMBER_PUBLIC_URL'],
])('warns that other devices cannot reach %s', async (_name, options, env, advice) => {
  const { stdout, stderr } = await pair(options, env);
  expect(stdout + stderr).toContain('[LAN_UNREACHABLE]');
  expect(stdout + stderr).toContain(advice);
});

describe('pair --tailscale', () => {
  const CONFIG = 'PUT /api/pichamber/tailscale/config';
  const pairOn = async (status, options) => {
    const server = await startServer({ pid: process.pid, routes: { [CONFIG]: status } });
    await recordRun(server.port, { pid: process.pid });
    return { ...await pair({ port: server.port, tailscale: true, ...options }), server };
  };

  test.each([
    [{ state: 'active', url: 'https://host.ts.net' }, ''],
    [{ state: 'needs-approval', approvalUrl: 'https://login.tailscale.com/a/abc123' },
      '[TAILSCALE_APPROVAL] Approve Tailscale access: https://login.tailscale.com/a/abc123\n'],
    [{ state: 'error', errorMessage: 'daemon unreachable' }, '[TAILSCALE_NOT_ACTIVE] Tailscale state is error: daemon unreachable.\n'],
  ])('--quiet prints only the link, and %j on stderr', async (status, warning) => {
    const { stdout, stderr, server } = await pairOn(status, { quiet: true });
    expect(stdout).toMatch(/^pichamber:\/\/connect\S+\n$/);
    expect(stderr).toBe(warning);
    expect(server.seen).toContain(CONFIG);
    // The server was already running.
    expect(serveCommand).not.toHaveBeenCalled();
    expect(linkIn(stdout).candidates.map(({ type }) => type)).toEqual(status.url ? ['lan', 'tailscale'] : ['lan']);
  });
});
