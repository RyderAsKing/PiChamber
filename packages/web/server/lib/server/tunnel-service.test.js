import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, expect, test } from 'vitest';

import { afterTest } from '../http.test-kit.js';
import { createTunnelService } from './tunnel-service.js';

let dataDir;
let service;
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-tunnel-test-'));
  afterTest(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  service = createTunnelService({
    dataDir,
    getPort: () => 3000,
    tunnelAuthController: { setActiveTunnel: () => { throw new Error('must not start'); }, listTunnelSessions: () => [] },
  });
});

test.each([
  ['no mode', {}, 'validation_error'],
  ['a blank mode', { mode: ' ' }, 'validation_error'],
  // Older versions could store quick mode.
  ['a removed quick tunnel', { mode: '  QUICK  ' }, 'quick_tunnel_removed'],
  ['an unknown mode', { mode: 'unknown-mode' }, 'mode_unsupported'],
  ['a remote tunnel without a token', { mode: 'managed-remote', hostname: 'box.example.com' }, 'validation_error'],
  ['a remote tunnel without a hostname', { mode: 'managed-remote', token: 'made-up' }, 'validation_error'],
])('refuses to start %s', async (_name, options, code) => {
  await expect(service.start(options)).rejects.toMatchObject({ code });
  await expect(service.getStatus()).resolves.toMatchObject({ active: false, url: null, mode: null, hasBootstrapToken: false });
});

test('says a token is saved without showing it, and keeps it private on disk', async () => {
  await service.saveManagedRemoteToken({ token: ' made-up-token ', hostname: 'tunnel.example.com' });
  const status = await service.getStatus();
  expect(status).toMatchObject({ hasManagedRemoteTunnelToken: true, managedRemoteTunnelHostname: 'tunnel.example.com', localPort: 3000 });
  expect(JSON.stringify(status)).not.toContain('made-up-token');
  const [file] = fs.readdirSync(dataDir);
  if (process.platform !== 'win32') expect(fs.statSync(path.join(dataDir, file)).mode & 0o077).toBe(0);
  await expect(service.saveManagedRemoteToken({ token: 'made-up-token' })).rejects.toMatchObject({ code: 'validation_error' });
});
