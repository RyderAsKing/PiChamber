import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { afterTest } from '../http.test-kit.js';
import { createTunnelAuth } from './tunnel-auth.js';
import { createTunnelService } from './tunnel-service.js';

const REMOTE = { mode: 'managed-remote', hostname: 'Box.example.com', token: 'made-up-token' };
let auth;
let service;
beforeEach(() => {
  auth = createTunnelAuth();
  service = createTunnelService({ getPort: () => 3000, tunnelAuthController: auth });
});
afterEach(() => { vi.unstubAllEnvs(); });

/** Puts a stand-in `cloudflared` first on PATH that connects and then waits. */
const useFakeCloudflared = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-tunnel-test-'));
  afterTest(async () => {
    await service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'cloudflared'), '#!/bin/sh\n[ "$1" = --version ] && { echo "cloudflared version 1"; exit 0; }\necho "Registered tunnel connection"\nexec sleep 30\n', { mode: 0o755 });
  vi.stubEnv('PATH', `${dir}${path.delimiter}${process.env.PATH}`);
};

const connect = (url) => {
  let cookie;
  const outcome = auth.exchangeBootstrapToken({
    req: { headers: {}, socket: { remoteAddress: '198.51.100.81' } },
    res: { setHeader: (_name, value) => { cookie = value; } },
    token: new URL(url).searchParams.get('t'),
  });
  return { ...outcome, cookie };
};

test.each([
  ['no mode', {}, 'validation_error'],
  ['a blank mode', { mode: ' ' }, 'validation_error'],
  // Older versions could store quick mode.
  ['a removed quick tunnel', { mode: '  QUICK  ' }, 'quick_tunnel_removed'],
  ['an unknown mode', { mode: 'unknown-mode' }, 'mode_unsupported'],
  ['a remote tunnel without a token', { ...REMOTE, token: ' ' }, 'validation_error'],
  ['a remote tunnel without a hostname', { ...REMOTE, hostname: undefined }, 'validation_error'],
])('refuses to start %s', async (_name, options, code) => {
  await expect(service.start(options)).rejects.toMatchObject({ code });
  await expect(service.getStatus()).resolves.toMatchObject({ active: false, url: null, mode: null, hasBootstrapToken: false, localPort: 3000 });
});

test.skipIf(process.platform === 'win32')('a link signs in for the time asked for, until the tunnel is replaced or stopped', async () => {
  useFakeCloudflared();
  const first = await service.start({ ...REMOTE, sessionTtlMs: 7_200_000 });
  expect(first).toMatchObject({ ok: true, url: 'https://box.example.com' });
  expect(first.replacedTunnel).toBeUndefined();
  expect(connect(first.connectUrl)).toMatchObject({ ok: true, cookie: expect.stringContaining('Max-Age=7200') });

  const second = await service.start(REMOTE);
  expect(second).toMatchObject({ replacedTunnel: true, replaced: { mode: 'managed-remote' }, invalidatedSessionCount: 1 });
  const status = await service.getStatus();
  expect(status).toMatchObject({ active: true, url: 'https://box.example.com', hasBootstrapToken: true });
  expect(JSON.stringify(status)).not.toContain('made-up-token');

  expect(await service.stop()).toEqual({ ok: true, revokedBootstrapCount: 1, invalidatedSessionCount: 0 });
  expect(connect(second.connectUrl)).toMatchObject({ ok: false, reason: 'inactive' });
});
