import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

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

/**
 * Puts a stand-in `cloudflared` first on PATH that connects and then waits.
 * The token says what else it does. Answers with who still runs.
 */
const useFakeCloudflared = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-tunnel-test-'));
  afterTest(async () => {
    await service.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'cloudflared'), `#!/bin/sh
[ "$1" = --version ] && { echo "cloudflared version 1"; exit 0; }
cd "${dir}"
token=$(cat "$4")
echo "$$ $token" >> started
trap '[ "$token" = one-port ] && rmdir port 2>/dev/null; exit 0' INT
[ "$token" = refused ] && { echo "Unauthorized: Invalid tunnel secret"; }
[ "$token" = one-port ] && { mkdir port 2>/dev/null || { echo "listen tcp 127.0.0.1:2000: bind: address already in use"; exit 1; }; }
[ "$token" = slow ] || echo "Registered tunnel connection"
until [ -e "end $token" ]; do sleep 0.02; done
`, { mode: 0o755 });
  vi.stubEnv('PATH', `${dir}${path.delimiter}${process.env.PATH}`);
  const isAlive = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };
  const started = () => (fs.existsSync(path.join(dir, 'started')) ? fs.readFileSync(path.join(dir, 'started'), 'utf8').trim().split('\n') : []);
  return {
    started: () => started().map((line) => line.split(' ')[1]),
    running: () => started().filter((line) => isAlive(Number(line.split(' ')[0]))).map((line) => line.split(' ')[1]),
    end: (token) => fs.writeFileSync(path.join(dir, `end ${token}`), ''),
  };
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

describe.skipIf(process.platform === 'win32')('the tunnel that runs', () => {
  const startWith = (token) => service.start({ ...REMOTE, token, hostname: `${token}.example.com` });
  const url = async () => (await service.getStatus()).url;

  test('ends with its cloudflared', async () => {
    const cloudflared = useFakeCloudflared();
    const { connectUrl } = await startWith('first');
    expect(service.isActive()).toBe(true);
    cloudflared.end('first');
    await vi.waitFor(() => expect(service.isActive()).toBe(false));
    expect(await service.getStatus()).toMatchObject({ active: false, url: null, hasBootstrapToken: false });
    expect(connect(connectUrl)).toMatchObject({ ok: false, reason: 'inactive' });
  });

  test('stays when its replacement cannot start', async () => {
    const cloudflared = useFakeCloudflared();
    const { connectUrl } = await startWith('first');
    await expect(startWith('refused')).rejects.toThrow('Unauthorized');
    await vi.waitFor(() => expect(cloudflared.running()).toEqual(['first']));
    expect([await url(), connect(connectUrl).ok]).toEqual(['https://first.example.com', true]);
  });

  test('is the last one asked for, and the only one', async () => {
    const cloudflared = useFakeCloudflared();
    await Promise.all([startWith('first'), startWith('second')]);
    expect(await url()).toBe('https://second.example.com');
    await vi.waitFor(() => expect(cloudflared.running()).toEqual(['second']));
  });

  test('makes room for one that needs its port', async () => {
    const cloudflared = useFakeCloudflared();
    await startWith('one-port');
    expect(await startWith('one-port')).toMatchObject({ replacedTunnel: true, revokedBootstrapCount: 1 });
    expect(cloudflared.started()).toEqual(['one-port', 'one-port', 'one-port']);
    expect([service.isActive(), cloudflared.running()]).toEqual([true, ['one-port']]);
  });

  test('is none after Stop, also when one was starting or waiting to', async () => {
    const cloudflared = useFakeCloudflared();
    const starts = Promise.allSettled([startWith('slow'), startWith('second')]);
    await vi.waitFor(() => expect(cloudflared.running()).toEqual(['slow']));
    await service.stop();
    expect((await starts).map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    await vi.waitFor(() => expect(cloudflared.running()).toEqual([]));
    expect([service.isActive(), cloudflared.started()]).toEqual([false, ['slow']]);
  });
});
