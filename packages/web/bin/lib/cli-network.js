import dgram from 'dgram';
import os from 'os';
import { randomInt } from 'node:crypto';
import { EXIT_CODE, TunnelCliError } from './cli-errors.js';
import {
  getUnauthenticatedLanErrorMessage,
  getUnauthenticatedPublicUrlErrorMessage,
  isNetworkExposedBindHost,
  isNetworkExposedPublicUrl,
  isUnsafeUnauthenticatedLanAllowed,
} from '../../server/lib/security/bind-host.js';
import { parsePublicUrl, PublicUrlError } from '../../server/lib/server/public-url.js';

// Browser-unsafe ports (Fetch/Chromium restricted ports).
const UNSAFE_BROWSER_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69,
  77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119,
  123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515,
  526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990,
  993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6697, 10080,
]);


function isUnsafeBrowserPort(port) {
  return UNSAFE_BROWSER_PORTS.has(port);
}

/** The address a server binds to: `--host`, then PICHAMBER_HOST, then loopback. */
function resolveBindHost(host) {
  return host?.trim() || process.env.PICHAMBER_HOST?.trim() || '127.0.0.1';
}

const isWildcardHost = (host) => ['0.0.0.0', '::', '[::]'].includes(host);

/** The address to reach a server at. One bound to every address answers on loopback. */
function resolveApiHost(host) {
  const bindHost = resolveBindHost(host);
  if (bindHost === '0.0.0.0') return '127.0.0.1';
  if (isWildcardHost(bindHost)) return '::1';
  return bindHost.replace(/^\[(.*)\]$/, '$1');
}

const formatHostForUrl = (host) => (host.includes(':') ? `[${host}]` : host);

function buildLocalUrl(port, endpoint = '', host) {
  return `http://${formatHostForUrl(resolveApiHost(host))}:${port}${endpoint}`;
}

/** The address this machine sends from. Connecting a UDP socket picks a route without sending anything. */
const getRoutedAddress = () => new Promise((resolve) => {
  const socket = dgram.createSocket('udp4');
  const finish = (address) => {
    socket.close();
    resolve(address);
  };
  socket.once('error', () => finish(null));
  socket.connect(80, '8.8.8.8', (error) => finish(error ? null : socket.address().address));
});

async function detectLanIPv4Address() {
  const routed = await getRoutedAddress();
  if (routed && routed !== '0.0.0.0' && !routed.startsWith('127.')) return routed;
  const entry = Object.values(os.networkInterfaces()).flat().find(({ family, internal }) => family === 'IPv4' && !internal);
  return entry?.address ?? null;
}

function assertSafeBrowserPort(port, context) {
  if (!isUnsafeBrowserPort(port)) return;
  throw new TunnelCliError(
    `${context} cannot use port ${port}. Port ${port} is browser-unsafe (ERR_UNSAFE_PORT) and is not supported for PiChamber UI at ${buildLocalUrl(port, '/')}. `
      + 'Use a safe port such as 3000, 5173, 8080, or a high ephemeral port.',
    EXIT_CODE.USAGE_ERROR,
  );
}

function hasUiPasswordConfigured(password) {
  return typeof password === 'string' && password.trim().length > 0;
}

// Without characters that look alike, so a printed password is easy to type
// on a phone or another machine.
const UI_PASSWORD_CHARSET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
const UI_PASSWORD_LENGTH = 16;

/**
 * The password to serve with. `--ui-password` without a value makes one, so
 * the protection asked for is never dropped. The caller shows a `generated`
 * password once: only its verifier is stored (cli-instance-auth.js).
 */
function resolveServeUiPassword({ uiPassword, explicitUiPassword }) {
  if (hasUiPasswordConfigured(uiPassword)) return { password: uiPassword, generated: false };
  if (!explicitUiPassword) return { password: undefined, generated: false };
  const characters = Array.from({ length: UI_PASSWORD_LENGTH }, () => UI_PASSWORD_CHARSET[randomInt(UI_PASSWORD_CHARSET.length)]);
  return { password: characters.join(''), generated: true };
}

// A public URL counts as exposure too: a reverse proxy publishes the server
// to other devices even while it binds to loopback. `uiPasswordConfigured`
// covers a relaunch that carries a password verifier instead of the password.
function assertAuthenticatedNetworkExposure({ host, uiPassword, uiPasswordConfigured = false, publicUrl = null }) {
  if (uiPasswordConfigured || hasUiPasswordConfigured(uiPassword) || isUnsafeUnauthenticatedLanAllowed()) return;
  const bindHost = resolveBindHost(host);
  if (isNetworkExposedBindHost(bindHost)) {
    throw new TunnelCliError(getUnauthenticatedLanErrorMessage(bindHost), EXIT_CODE.AUTH_CONFIG_ERROR);
  }
  if (isNetworkExposedPublicUrl(publicUrl)) {
    throw new TunnelCliError(getUnauthenticatedPublicUrlErrorMessage(), EXIT_CODE.AUTH_CONFIG_ERROR);
  }
}

// The public URL a reverse proxy serves PiChamber at: `--public-url` (already
// validated by the argument parser), else PICHAMBER_PUBLIC_URL. A set but
// invalid env value fails as a usage error in every output mode, before any
// server starts.
function resolvePublicUrlOption({ publicUrl }) {
  if (publicUrl) return publicUrl;
  try {
    return parsePublicUrl(process.env.PICHAMBER_PUBLIC_URL);
  } catch (error) {
    if (error instanceof PublicUrlError) throw new TunnelCliError(error.message, EXIT_CODE.USAGE_ERROR);
    throw error;
  }
}

export {
  assertAuthenticatedNetworkExposure,
  assertSafeBrowserPort,
  buildLocalUrl,
  detectLanIPv4Address,
  formatHostForUrl,
  hasUiPasswordConfigured,
  isUnsafeBrowserPort,
  isWildcardHost,
  resolveApiHost,
  resolveBindHost,
  resolvePublicUrlOption,
  resolveServeUiPassword,
};
