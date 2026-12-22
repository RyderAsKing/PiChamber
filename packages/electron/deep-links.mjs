// What `pichamber://` links do: pair with a server, switch host, open a
// session, or bring the app forward.

import { BrowserWindow, dialog } from 'electron';
import log from 'electron-log/main.js';

import { state } from './desktop-context.mjs';
import { localRuntime, readHostsConfig, redeemPairing } from './desktop-hosts.mjs';
import { parseDeepLink, parsePairingLink } from './deep-link-url.mjs';
import { LOCAL_HOST_ID, findHost, hostRuntime } from './host-records.mjs';
import { uiUrlFor } from './startup.mjs';
import { activateMainWindow, openInMainWindow, revealMainWindow, whenMainWindowReady } from './windows.mjs';

const switchToHost = async (id) => {
  const isLocal = id === LOCAL_HOST_ID;
  const host = isLocal ? null : findHost(readHostsConfig(), id);
  if (!isLocal && !host) {
    log.warn('[electron] deep-link host not found:', id);
    return;
  }
  const runtime = isLocal ? localRuntime() : hostRuntime(host);
  if (!runtime.apiBaseUrl) {
    log.warn('[electron] deep-link host has no target URL:', id);
    return;
  }
  log.info('[electron] switching to host', { id });
  await activateMainWindow({
    url: uiUrlFor(runtime),
    runtime,
    bootOutcome: isLocal
      ? { target: 'local', status: 'ok' }
      : { target: 'remote', status: 'ok', hostId: id, url: runtime.apiBaseUrl },
  });
};

// A connect link can be triggered from a browser/email/chat with no in-app
// interaction. Importing it stores a client token and points all of this app's
// API traffic at the given server, so require explicit consent BEFORE writing
// anything to the hosts config. Never surface the token.
const confirmPairing = async ({ label, fingerprint, candidates }) => {
  const visible = BrowserWindow.getAllWindows().find((window) => window.isVisible());
  visible?.focus();
  const options = {
    type: 'warning',
    title: 'Connect to PiChamber server?',
    message: `Connect to "${fingerprint ? `${label} (${fingerprint})` : label}"?`,
    detail:
      `This will add ${candidates[0].url} as a remote instance and route this app's activity ` +
      'through it. Only continue if you trust this server and started the connection yourself.',
    buttons: ['Connect', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  };
  const { response } = visible
    ? await dialog.showMessageBox(visible, options)
    : await dialog.showMessageBox(options);
  return response === 0;
};

const connect = async (url) => {
  const pairing = parsePairingLink(url);
  if (!pairing) {
    log.warn('[electron] invalid connect deep-link payload');
    return;
  }
  if (!await confirmPairing(pairing)) {
    log.info('[electron] connect pairing deep-link declined by user');
    return;
  }
  const hostId = await redeemPairing(pairing);
  if (hostId) await switchToHost(hostId);
  else log.warn('[electron] connect pairing found no reachable server that accepted it');
};

const openDeepLink = async ({ type, value, url }) => {
  log.info('[electron] opening deep-link', { type });
  if (type === 'connect') await connect(url);
  else if (type === 'host' && value) await switchToHost(value);
  else if (type === 'session' && value) await openInMainWindow({ sessionId: value });
  else if (type === 'focus') await revealMainWindow();
  else log.warn('[electron] unknown deep-link action:', type);
};

/** Open links now, or once the main window shows the app. */
export const handleDeepLinks = (links) => {
  for (const link of links.map(parseDeepLink).filter(Boolean)) {
    whenMainWindowReady(() => {
      openDeepLink(link).catch((error) => log.warn('[electron] deep-link failed:', error));
    });
  }
};
