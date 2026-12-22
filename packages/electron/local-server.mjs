// The in-process PiChamber server: where it listens, what it is told through
// the environment, and how quitting stops it.

import log from 'electron-log/main.js';
import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { recordStartupPhase, resourceRoot, state } from './desktop-context.mjs';
import { isAnyWindowFocused, showDesktopNotification } from './desktop-notifications.mjs';
import { text } from './host-records.mjs';
import { createQuitServerStop } from './quit-server-stop.mjs';
import { mutateSettings, readSettings } from './settings-store.mjs';
import { inheritUserShellEnv } from './shell-env.mjs';

const DEFAULT_PORT = 57123;

/** Port the host can bind, or null; port 0 asks for any free one. */
const probePort = (port, host) => new Promise((resolve) => {
  const server = net.createServer();
  server.once('error', () => resolve(null));
  server.listen(port, host, () => {
    const { port: boundPort } = server.address();
    server.close(() => resolve(boundPort));
  });
});

// Probe before starting the server: it sets up a lot of global state before
// binding, and starting it twice would double-wire runtimes.
const choosePort = async (storedPort, host) => {
  for (const port of [storedPort, DEFAULT_PORT, 0]) {
    if (!Number.isInteger(port)) continue;
    const available = await probePort(port, host);
    if (available) return available;
  }
  throw new Error('No free port for the PiChamber server');
};

export const shouldSkipLocalServer = () => {
  inheritUserShellEnv();
  return process.env.PICHAMBER_SKIP_LOCAL_SERVER === '1';
};

export const spawnLocalServer = async () => {
  const startedAt = performance.now();
  recordStartupPhase('electron.server.start');
  inheritUserShellEnv();

  const settings = readSettings();
  // "Desktop Network Access" binds on all interfaces so phones on the same
  // Wi-Fi can reach the app. Never without a password.
  const uiPassword = text(settings.desktopUiPassword);
  const lanRequested = settings.desktopLanAccessEnabled === true;
  const lanAccess = lanRequested && Boolean(uiPassword);
  if (lanRequested && !lanAccess) {
    log.warn('[desktop] LAN access was requested without a desktop UI password; starting on loopback only.');
  }
  const host = lanAccess ? '0.0.0.0' : '127.0.0.1';

  const setOrUnset = (name, value) => {
    if (value) process.env[name] = value;
    else delete process.env[name];
  };
  // The server module reads some of these at import time, so they must be set
  // before the first import. Electron main and the server share this env.
  Object.assign(process.env, {
    PICHAMBER_HOST: host,
    PICHAMBER_DESKTOP_LAN_ACCESS_ACTIVE: String(lanAccess),
    PICHAMBER_DIST_DIR: path.join(resourceRoot(), 'web-dist'),
    PICHAMBER_RUNTIME: 'desktop',
    PICHAMBER_DESKTOP_NOTIFY: 'true',
    PICHAMBER_SKIP_API_COMPRESSION: process.env.PICHAMBER_SKIP_API_COMPRESSION || 'true',
    NO_PROXY: process.env.NO_PROXY || 'localhost,127.0.0.1',
    no_proxy: process.env.no_proxy || 'localhost,127.0.0.1',
  });
  setOrUnset('PICHAMBER_DESKTOP_LAN_ACCESS_BLOCKED_REASON', lanRequested && !lanAccess && 'missing-password');
  setOrUnset('PICHAMBER_UI_PASSWORD', uiPassword);

  const port = await choosePort(settings.desktopLocalPort, host);
  const { startWebUiServer } = await import('@pi-chamber/web/server/index.js');
  state.serverHandle = await startWebUiServer({
    port,
    host,
    uiPassword: uiPassword || null,
    attachSignals: false,
    exitOnShutdown: false,
    apiOnly: false,
    onDesktopNotification: (payload) => showDesktopNotification(payload, { hostKey: state.localUrl }),
    getIsWindowFocused: isAnyWindowFocused,
    getDesktopRuntimeConfig: () => ({
      apiBaseUrl: state.runtime.apiBaseUrl,
      requestHeaders: state.runtime.requestHeaders,
    }),
  });
  recordStartupPhase('electron.server.ready', { durationMs: performance.now() - startedAt });

  const boundPort = state.serverHandle.getPort();
  await mutateSettings((current) => {
    current.desktopLocalPort = boundPort;
  });
  return `http://127.0.0.1:${boundPort}`;
};

// The server removes its Tailscale mapping on its stop path, so quitting must
// await the stop (bounded) rather than firing it off. Single-flight:
// concurrent quit signals share one stop.
const quitServerStop = createQuitServerStop({
  onError: (error) => log.warn('[electron] failed to stop the PiChamber server on quit:', error),
});

/** Never rejects, so the caller always reaches `app.exit`. */
export const stopServerForQuit = () => {
  const handle = state.serverHandle;
  state.serverHandle = null;
  return quitServerStop.requestStop(handle);
};

/**
 * LAN IPv4 of the interface that routes to the public internet. UDP "connect"
 * is a kernel-side route lookup, no packet goes out, and it picks what a phone
 * on the same Wi-Fi needs to reach us. Falls back to the first external
 * interface, e.g. without a default route.
 */
export const detectLanAddress = async () => {
  const routed = await new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const finish = (address) => {
      socket.close();
      resolve(address);
    };
    socket.once('error', () => finish(null));
    socket.connect(80, '8.8.8.8', () => finish(socket.address().address));
  });
  if (routed && routed !== '0.0.0.0' && !routed.startsWith('127.')) return routed;
  return Object.values(os.networkInterfaces()).flat()
    .find((entry) => entry.family === 'IPv4' && !entry.internal)?.address ?? null;
};
