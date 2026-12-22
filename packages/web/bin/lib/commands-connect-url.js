import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { EXIT_CODE, TunnelCliError } from './cli-errors.js';
import {
  assertSafeBrowserPort,
  buildLocalUrl,
  detectLanIPv4Address,
  formatHostForUrl,
  isWildcardHost,
  resolveBindHost,
  resolvePublicUrlOption,
} from './cli-network.js';
import { discoverRunningInstances } from './cli-lifecycle.js';
import { requestJson } from './cli-http.js';
import { inDataDir, readJsonObject } from './cli-paths.js';
import { readRunSettings } from './cli-process.js';
import { isLoopbackBindHost } from '../../server/lib/security/bind-host.js';
import { resolvePiChamberDataDir } from '../../server/lib/pichamber-data-dir.js';
import { parsePublicUrl } from '../../server/lib/server/public-url.js';
import { createRemoteClientAuthRuntime } from '../../server/lib/client-auth/remote-clients.js';
import { createClientPairingRuntime } from '../../server/lib/client-auth/pairing.js';
import { createRelayIdentityRuntime } from '../../server/lib/relay/identity.js';
import { createRelayIdentityStore } from '../../server/lib/relay/identity-store.js';
import {
  intro,
  outro,
  log,
  canPrompt,
  isQuietMode,
  startStep,
  printQrCode,
  printResult,
  logStatus,
} from '../cli-output.js';

// Approving Tailscale may take a person up to five minutes.
const TAILSCALE_WAIT_MS = 6 * 60 * 1000;
const TAILSCALE_POLL_MS = 2000;
const TAILSCALE_FINAL_STATES = new Set(['active', 'needs-approval', 'conflict', 'blocked', 'error', 'unavailable']);

const usageError = (message) => new TunnelCliError(message, EXIT_CODE.USAGE_ERROR);

/**
 * Turns Tailscale on in the running server, which keeps the setting, and
 * waits for a final state. One that is not active is returned too: the link
 * still works over its other addresses.
 */
async function enableTailscale({ port, httpsPort = 443, ...options }) {
  const mode = options.public ? 'public' : 'private';
  const step = startStep(options, `Enabling Tailscale ${mode === 'public' ? 'Funnel (public)' : 'serve (tailnet-only)'} on port ${port}...`);
  try {
    const { response, body } = await requestJson(port, '/api/pichamber/tailscale/config', {
      ...options,
      method: 'PUT',
      body: JSON.stringify({ enabled: true, mode, httpsPort }),
      timeoutMs: 15000,
    });
    if (!response.ok) {
      const isRefused = response.status === 403 || response.status === 422;
      throw new TunnelCliError(body?.error || 'Failed to enable Tailscale.', isRefused ? EXIT_CODE.AUTH_CONFIG_ERROR : EXIT_CODE.GENERAL_ERROR);
    }
    let status = body;
    const deadline = Date.now() + TAILSCALE_WAIT_MS;
    while (!TAILSCALE_FINAL_STATES.has(status?.state)) {
      if (Date.now() >= deadline) throw new Error('Timed out waiting for Tailscale to become active.');
      await new Promise((resolve) => setTimeout(resolve, TAILSCALE_POLL_MS));
      const polled = await requestJson(port, '/api/pichamber/tailscale/status', { ...options, timeoutMs: 8000 });
      if (polled.response.ok && polled.body) status = polled.body;
    }
    step.done(`Tailscale state: ${status.state}`);
    return status;
  } catch (error) {
    step.fail('Tailscale setup failed');
    throw error;
  }
}

/** What to tell the user when Tailscale is not active, as `[code, text]`, or null. */
function describeInactiveTailscale(status) {
  if (!status || status.state === 'active') return null;
  if (status.state === 'needs-approval' && status.approvalUrl) return ['[TAILSCALE_APPROVAL]', `Approve Tailscale access: ${status.approvalUrl}`];
  return ['[TAILSCALE_NOT_ACTIVE]', `Tailscale state is ${status.state}${status.errorMessage ? `: ${status.errorMessage}` : ''}.`];
}

const readRelayUrl = (value) => {
  const text = typeof value === 'string' ? value.trim() : '';
  return URL.canParse(text) && ['ws:', 'wss:'].includes(new URL(text).protocol) ? text : null;
};

/**
 * The relay as an address for the link. Only a relay the user named counts,
 * in PICHAMBER_RELAY_URL or the settings: there is no hosted one. The address
 * holds no secret. A client redeems the pairing secret through the relay's
 * encrypted tunnel, as over any other address.
 */
async function buildRelayCandidate(options) {
  const { privateRelay } = readJsonObject(inDataDir('settings.json')) ?? {};
  const relayUrl = readRelayUrl(process.env.PICHAMBER_RELAY_URL) ?? readRelayUrl(privateRelay?.relayUrl);
  const isEnabled = privateRelay?.enabled === true;
  if (!relayUrl && options.relay) {
    throw usageError('Relay requested but no relay URL is configured. Set PICHAMBER_RELAY_URL to a ws:// or wss:// relay URL (self-hosted relay) and try again.');
  }
  if (!options.relay && !isEnabled) return { candidate: null };
  if (!relayUrl) {
    return { candidate: null, warning: 'Relay is enabled in settings but no relay URL is configured (PICHAMBER_RELAY_URL). The link has no relay fallback.' };
  }
  const identity = createRelayIdentityRuntime({ crypto, ...createRelayIdentityStore({ dataDir: resolvePiChamberDataDir() }) });
  const { serverId, hostEncPubJwk } = await identity.getRelayIdentity();
  return { candidate: { type: 'relay', relayUrl, serverId, hostEncPubJwk, priority: 30 } };
}

/** Writes to the files the running server reads, so it can redeem the pairing. */
async function createPairing({ label, usesRelay }) {
  const fsPromises = fs.promises;
  const remoteClientAuthRuntime = createRemoteClientAuthRuntime({ fsPromises, crypto, storePath: inDataDir('remote-clients.json') });
  const pairings = createClientPairingRuntime({
    fsPromises,
    path,
    crypto,
    storePath: inDataDir('client-pairing-sessions.json'),
    remoteClientAuthRuntime,
  });
  return (await pairings.createPairingSession({ label, usesRelay })).pairing;
}

/** Keep in step with encodePairingConnectionPayload in @pichamber/ui, which the CLI cannot import. */
function buildConnectUrl({ id, secret, fingerprint, expiresAt }, label, candidates) {
  const payload = { v: 2, pairingId: id, secret, label, fingerprint, expiresAt, candidates };
  return `pichamber://connect?v=2&p=${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
}

/** An http or https URL without a trailing slash, or null. */
function readServerUrl(value) {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  url.hash = '';
  return ['http:', 'https:'].includes(url.protocol) ? url.href.replace(/\/+$/, '') : null;
}

const isLoopbackUrl = (url) => isLoopbackBindHost(new URL(url).hostname);

/** The address other devices reach the server at, as far as this machine can tell, and where it came from. */
async function resolveServerUrl({ port, host }, settings) {
  const bindHost = resolveBindHost(host || process.env.PICHAMBER_HOST || settings.host);
  // `--host` may also be the full address of a server behind a proxy.
  const configuredUrl = readServerUrl(bindHost);
  if (configuredUrl) return { serverUrl: configuredUrl, source: 'configured-host' };
  if (!isWildcardHost(bindHost)) return { serverUrl: buildLocalUrl(port, '', bindHost), source: 'configured-host' };
  // A container sees only its own address, on Docker's bridge and with the
  // unmapped port, which other devices cannot reach.
  const isContainer = process.env.PICHAMBER_DEPLOYMENT_KIND === 'docker';
  const lanAddress = isContainer ? null : await detectLanIPv4Address();
  if (lanAddress) return { serverUrl: `http://${formatHostForUrl(lanAddress)}:${port}`, source: 'lan-detected' };
  return { serverUrl: buildLocalUrl(port), source: isContainer ? 'docker-container' : 'loopback-fallback' };
}

/** Says how far the server's own address reaches when other devices may not get there. */
function showReach({ source, serverUrl, publicUrl, relay }) {
  const warn = (text) => logStatus('warning', '[LAN_UNREACHABLE]', text);
  if (source === 'lan-detected') {
    log.info('Detected a LAN address because PiChamber is bound to all interfaces. Use --server to override it.');
  } else if (source === 'loopback-fallback') {
    log.warn('PiChamber is bound to all interfaces, but no LAN address was detected. Use --server to provide a reachable URL.');
  } else if (publicUrl) {
    // Other devices use that one.
  } else if (source === 'docker-container') {
    warn('PiChamber runs in a container, and other devices cannot reach its own address. Set PICHAMBER_PUBLIC_URL, or use --server with the address and port the host publishes.');
  } else if (isLoopbackUrl(serverUrl)) {
    warn(relay
      ? 'PiChamber only listens on this machine, so devices will always connect through the relay. Restart with --lan to allow direct home-network connections.'
      : 'PiChamber only listens on this machine, so other devices cannot use this link. Restart with --lan, or use --server to provide a reachable URL.');
  }
}

function createConnectUrlCommand({ serveCommand }) {
  return async function connectUrlCommand(options = {}) {
    const { port } = options;
    assertSafeBrowserPort(port, 'PiChamber pair');
    if ((options.public || options.httpsPort) && !options.tailscale) throw usageError('Use --tailscale with --public / --https-port.');
    const explicitUrl = options.server ? readServerUrl(options.server) : null;
    if (options.server && !explicitUrl) throw usageError('Invalid --server URL. Use an http:// or https:// URL.');
    const requestedPublicUrl = explicitUrl ? null : resolvePublicUrlOption(options);
    const relay = await buildRelayCandidate(options);

    const autoStarted = !(await discoverRunningInstances()).some((entry) => entry.port === port);
    if (autoStarted) {
      const { host, lan, uiPassword, explicitUiPassword, apiOnly } = options;
      await serveCommand({
        port, explicitPort: true, host, lan, publicUrl: requestedPublicUrl, uiPassword, explicitUiPassword, apiOnly, quiet: true, silent: true,
      });
    }

    // --server is the only direct address. Otherwise the public URL goes
    // first, by the rule `restart` keeps: the flag, what the running server
    // was started with, then the environment.
    const settings = readRunSettings(port) ?? {};
    const { serverUrl, source } = explicitUrl ? { serverUrl: explicitUrl, source: 'explicit' } : await resolveServerUrl(options, settings);
    const publicUrl = explicitUrl ? null : options.publicUrl || parsePublicUrl(settings.publicUrl, { source: 'stored --public-url' }) || requestedPublicUrl;

    // Clients try the lowest priority number first, and the relay last. Next
    // to a public URL, a loopback address is one no other device can use.
    const directUrls = publicUrl ? [publicUrl, ...(isLoopbackUrl(serverUrl) ? [] : [serverUrl])] : [serverUrl];
    const candidates = [...new Set(directUrls)].map((url) => ({ type: url.startsWith('https://') ? 'tunnel' : 'lan', url, priority: 10 }));
    if (relay.candidate) candidates.push(relay.candidate);
    const tailscale = options.tailscale ? await enableTailscale(options) : null;
    if (tailscale?.url && !candidates.some(({ url }) => url === tailscale.url)) {
      candidates.push({ type: 'tailscale', url: tailscale.url, mode: tailscale.mode || 'private', priority: 20 });
    }

    const label = options.name || os.hostname();
    const pairing = await createPairing({ label, usesRelay: Boolean(relay.candidate) });
    const connectUrl = buildConnectUrl(pairing, label, candidates);
    const tailscaleNotice = describeInactiveTailscale(tailscale);
    // Scripts read only the link from stdout.
    if (isQuietMode(options) && tailscaleNotice) process.stderr.write(`${tailscaleNotice.join(' ')}\n`);

    printResult(options, {
      json: {
        serverUrl,
        publicUrl,
        connectUrl,
        pairingId: pairing.id,
        fingerprint: pairing.fingerprint,
        expiresAt: pairing.expiresAt,
        candidates,
        autoStarted,
        ...(tailscale ? { tailscale } : {}),
      },
      quiet: connectUrl,
      human() {
        intro('PiChamber pairing link');
        if (autoStarted) logStatus('success', `started PiChamber on port ${port}`);
        logStatus('success', connectUrl);
        if (publicUrl) log.info(`Public URL: ${publicUrl}`);
        log.info(`Server URL: ${serverUrl}`);
        if (tailscaleNotice) logStatus('warning', ...tailscaleNotice);
        else if (tailscale?.url) log.info(`Tailscale URL: ${tailscale.url}`);
        if (relay.candidate) log.info(`Relay fallback: ${relay.candidate.relayUrl}`);
        if (relay.warning) logStatus('warning', '[RELAY_NO_URL]', relay.warning);
        if (pairing.fingerprint) log.info(`Fingerprint: ${pairing.fingerprint}`);
        showReach({ source, serverUrl, publicUrl, relay: options.relay });
        log.info('Scan or paste this link into another PiChamber client. It is single-use and expires.');
      },
    });
    // Only a terminal can show the picture; piped output stays the link.
    if (canPrompt(options)) {
      if (options.qr) await printQrCode(connectUrl);
      outro('pairing link generated');
    }
  };
}

export { createConnectUrlCommand };
