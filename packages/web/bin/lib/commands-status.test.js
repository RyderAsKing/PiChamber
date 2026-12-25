import { expect, test } from 'vitest';

import { capture, recordRun, startServer, useTempDataDir } from '../cli.test-kit.js';
import { statusCommand } from './commands-status.js';

useTempDataDir();

const URL = 'https://host.ts.net:8443';

test.each([
  ['off', { state: 'off' }, '', ''],
  ['active', { state: 'active', url: URL, config: { mode: 'private' } }, ` tailscale:active tailscale-url:${URL}`, `tailscale: active (${URL})`],
  ['active without a URL', { state: 'active' }, ' tailscale:active', 'tailscale: active'],
  ['public, name not live yet', { state: 'active', url: URL, publicDns: 'pending' },
    ` tailscale:active tailscale-url:${URL} tailscale-public-dns:pending`, `tailscale: active (${URL}); public DNS pending`],
  ['public, name not checked', { state: 'active', url: URL, publicDns: 'unknown' },
    ` tailscale:active tailscale-url:${URL} tailscale-public-dns:unknown`, `tailscale: active (${URL}); public DNS unknown`],
  ['public and live', { state: 'active', url: URL, publicDns: 'ready' },
    ` tailscale:active tailscale-url:${URL} tailscale-public-dns:ready`, `tailscale: active (${URL})`],
])('shows Tailscale %s in every output mode', async (_name, body, quiet, human) => {
  const { port } = await startServer({ pid: process.pid, routes: { 'GET /api/pichamber/tailscale/status': body } });
  await recordRun(port, { pid: process.pid, hasUiPassword: true, publicUrl: 'https://pichamber.example.com' });
  const status = async (mode) => (await capture(() => statusCommand({ explicitPort: true, port, ...mode }))).stdout;

  expect(await status({ quiet: true })).toBe(`port ${port} mode:daemon pass:yes public-url:https://pichamber.example.com${quiet}\n`);
  const { config, ...shown } = body;
  expect(JSON.parse(await status({ json: true })).instances).toEqual([expect.objectContaining({
    runtime: 'cli', port, passwordProtected: true, tailscale: { ...shown, ...config },
  })]);
  const details = (await status({})).split('\n').find((line) => line.includes('password: yes'));
  expect(details.trimEnd().endsWith(['public: https://pichamber.example.com', human].filter(Boolean).join('; '))).toBe(true);
});

test('says when an instance has no password', async () => {
  const { port } = await startServer({ pid: process.pid });
  await recordRun(port, { pid: process.pid });
  const status = async (mode) => (await capture(() => statusCommand({ explicitPort: true, port, ...mode }))).stdout;
  expect(await status({ quiet: true })).toContain(' pass:no');
  expect(await status({})).toContain('password: no');
});

// Only Linux answers on every 127.x address without setting it up.
test.skipIf(process.platform !== 'linux')('asks a server where it listens', async () => {
  const host = '127.0.0.9';
  const { port } = await startServer({
    pid: process.pid, host, cliToken: 'oc_cli_test', routes: { 'GET /api/pichamber/tailscale/status': { state: 'active', url: URL } },
  });
  await recordRun(port, { pid: process.pid, host, hasUiPassword: true, cliToken: 'oc_cli_test' });
  expect((await capture(() => statusCommand({ quiet: true }))).stdout).toContain(` tailscale-url:${URL}`);
});

test('says when nothing runs', async () => {
  expect((await capture(() => statusCommand({ quiet: true }))).stdout).toBe('stopped\n');
});
