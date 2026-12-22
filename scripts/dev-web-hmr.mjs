#!/usr/bin/env node
// Serves the web app through Vite with hot reload, beside the API server.
import { rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDevProcesses } from './dev-processes.mjs';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../packages/web');
const uiPort = process.env.PICHAMBER_HMR_UI_PORT || '5180';
const backendPort = process.env.PICHAMBER_HMR_API_PORT || '3902';
const hmrHost = process.env.PICHAMBER_HMR_HOST || '127.0.0.1';
const log = (message) => console.log(`[dev:web:hmr] ${message}`);

for (const cacheDir of ['.vite', '.vite-temp']) {
  rmSync(path.join(webRoot, 'node_modules', cacheDir), { recursive: true, force: true });
}

const processes = createDevProcesses('dev:web:hmr', { detached: process.platform === 'darwin' });
processes.run('api', 'bun', ['run', '--cwd', 'packages/web', 'dev:server:watch'], {
  env: { PICHAMBER_PORT: backendPort },
});
processes.run('vite', 'bun', ['x', 'vite', '--force', '--host', hmrHost, '--port', uiPort, '--strictPort'], {
  cwd: webRoot,
  env: { PICHAMBER_PORT: backendPort, PICHAMBER_DISABLE_PWA_DEV: '1' },
});

log(`UI with HMR: http://127.0.0.1:${uiPort}`);
if (hmrHost === '0.0.0.0' || hmrHost === '::') {
  const lanAddresses = Object.values(os.networkInterfaces()).flat()
    .filter((address) => address.family === 'IPv4' && !address.internal);
  for (const { address } of lanAddresses) log(`LAN/mobile UI: http://${address}:${uiPort}`);
  if (lanAddresses.length === 0) log('LAN/mobile UI: no LAN IPv4 address found');
}
log(`API: http://127.0.0.1:${backendPort}`);
log('IMPORTANT: open UI URL above for HMR; backend URL has no HMR');
