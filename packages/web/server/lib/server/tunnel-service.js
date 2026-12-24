import crypto from 'node:crypto';
import {
  checkCloudflaredAvailable,
  startCloudflareManagedRemoteTunnel,
  startCloudflareManagedLocalTunnel,
} from '../cloudflare-tunnel.js';
import { getTunnelDependencyInstallInfo } from '../tunnels/install-help.js';

// Quick tunnels were removed: their ephemeral URL changed on every restart and
// broke saved device connections. Use `pichamber pair --tailscale [--public]`
// or a managed-remote tunnel with your own hostname instead.
const QUICK_TUNNEL_REMOVED = 'Quick tunnels were removed because their URL changed on every restart. Use `pichamber pair --tailscale [--public]` or `pichamber tunnel start --mode managed-remote --token-file <path> --hostname <host>`.';
const MODE_REQUIRED = 'A tunnel mode is required (--mode managed-remote or --mode managed-local). Quick tunnels were removed; use `pichamber pair --tailscale [--public]` or a managed-remote tunnel with your own hostname.';

const BOOTSTRAP_TTL_MS = 30 * 60 * 1000;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

const codedError = (code, message) => Object.assign(new Error(message), { code });
const trimmed = (value) => (typeof value === 'string' ? value.trim() : '');
const positiveOr = (value, fallback) => (Number.isFinite(value) && value > 0 ? value : fallback);

export const createTunnelService = ({ getPort, tunnelAuthController }) => {
  let active = null; // { controller, url, mode }
  /** Aborts what is starting, or waits to. */
  let starting = new AbortController();
  /** One start at a time, so each finds the tunnel of the one before and replaces it. */
  let lastStart = Promise.resolve();

  const endActive = () => {
    active?.controller.stop();
    active = null;
    return tunnelAuthController.clearActiveTunnel();
  };

  const getStatus = async () => ({
    active: Boolean(active),
    url: active?.url ?? null,
    mode: active?.mode ?? null,
    provider: 'cloudflare',
    ...tunnelAuthController.getBootstrapStatus(),
    activeSessions: tunnelAuthController.listTunnelSessions(),
    localPort: getPort(),
  });

  const check = async () => {
    const { available, version } = await checkCloudflaredAvailable();
    const { dependency, installCommand, message } = getTunnelDependencyInstallInfo(process.platform);
    return {
      available,
      provider: 'cloudflare',
      version,
      dependency,
      installCommand: available ? null : installCommand,
      platform: process.platform,
      message: available ? null : message,
    };
  };

  const stop = async () => {
    starting.abort();
    starting = new AbortController();
    return { ok: true, ...endActive() };
  };

  const connect = async ({ mode, hostname, token, configPath, connectTtlMs, sessionTtlMs }, signal) => {
    const { available, path: binaryPath } = await checkCloudflaredAvailable();
    if (!available) {
      throw codedError('missing_dependency', getTunnelDependencyInstallInfo(process.platform).message);
    }
    if (signal.aborted) throw new Error('The tunnel was stopped before it started');

    const run = () => (mode === 'managed-remote'
      ? startCloudflareManagedRemoteTunnel({ binaryPath, token, hostname, signal })
      : startCloudflareManagedLocalTunnel({ binaryPath, configPath, hostname, signal }));
    const replaced = active;
    let revoked;
    // The old tunnel goes once the new one is up, so a start that fails leaves it as it was.
    const controller = await run().catch((error) => {
      if (error.code !== 'port_in_use' || !replaced) throw error;
      // The config names one metrics port, which only one cloudflared can have.
      revoked = endActive();
      return replaced.controller.ended.then(run);
    });
    if (signal.aborted) {
      controller.stop();
      throw new Error('The tunnel was stopped before it was up');
    }

    revoked ??= endActive();
    active = { controller, url: controller.publicUrl, mode };
    void controller.ended.then(() => { if (active?.controller === controller) endActive(); });
    tunnelAuthController.setActiveTunnel({ tunnelId: crypto.randomUUID(), publicUrl: active.url, mode });
    const bootstrap = tunnelAuthController.issueBootstrapToken({
      ttlMs: positiveOr(connectTtlMs, BOOTSTRAP_TTL_MS),
      sessionTtlMs: positiveOr(sessionTtlMs, SESSION_TTL_MS),
    });

    return {
      ok: true,
      url: active.url,
      mode,
      provider: 'cloudflare',
      connectUrl: `${active.url}/connect?t=${encodeURIComponent(bootstrap.token)}`,
      bootstrapExpiresAt: bootstrap.expiresAt,
      ...(replaced ? { replacedTunnel: true, replaced: { mode: replaced.mode }, ...revoked } : {}),
    };
  };

  const start = async (options) => {
    const mode = trimmed(options.mode).toLowerCase();
    const hostname = trimmed(options.hostname);
    const token = trimmed(options.token);

    // Validate mode-specific inputs before checking binary availability so the
    // user gets an actionable validation error even when cloudflared is missing.
    if (mode === 'quick') throw codedError('quick_tunnel_removed', QUICK_TUNNEL_REMOVED);
    if (!mode) throw codedError('validation_error', MODE_REQUIRED);
    if (mode === 'managed-remote') {
      if (!token) throw codedError('validation_error', 'Managed remote tunnel token is required');
      if (!hostname) throw codedError('validation_error', 'Managed remote tunnel hostname is required');
    } else if (mode !== 'managed-local') {
      throw codedError('mode_unsupported', `Unsupported tunnel mode: ${mode}`);
    }

    const { signal } = starting;
    const started = lastStart.then(() => connect({ ...options, mode, hostname, token, configPath: trimmed(options.configPath) }, signal));
    lastStart = started.catch(() => {});
    return started;
  };

  return { isActive: () => Boolean(active), getStatus, check, start, stop };
};
