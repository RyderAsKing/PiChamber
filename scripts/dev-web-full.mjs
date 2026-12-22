#!/usr/bin/env node
// Rebuilds the web app on every change and serves the build from the API server.
import { createDevProcesses } from './dev-processes.mjs';

const processes = createDevProcesses('dev:web:full', { detached: process.platform !== 'win32' });
const build = processes.run('build', 'bun', ['run', '--cwd', 'packages/web', 'build:watch'], {
  stdio: ['inherit', 'pipe', 'pipe'],
});

let apiStarted = false;

// The API server serves the build, so it starts after the first one.
const startApiOnceBuilt = (text) => {
  if (apiStarted || processes.isStopping() || !/\bbuilt in\b|watching for file changes/i.test(text)) return;
  apiStarted = true;
  console.log('[dev:web:full] Initial frontend build ready, starting API watcher...');
  processes.run('api', 'bun', ['run', '--cwd', 'packages/web', 'dev:server:watch']);
};

for (const stream of ['stdout', 'stderr']) {
  build[stream].on('data', (chunk) => {
    process[stream].write(chunk);
    startApiOnceBuilt(chunk.toString());
  });
}
