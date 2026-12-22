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
    active?.controller.stop();
    active = null;
    return { ok: true, ...tunnelAuthController.clearActiveTunnel() };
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

    const previousMode = active?.mode;
    const revoked = active ? await stop() : null;

    const { available, path: binaryPath } = await checkCloudflaredAvailable();
    if (!available) {
      throw codedError('missing_dependency', getTunnelDependencyInstallInfo(process.platform).message);
    }

    const controller = mode === 'managed-remote'
      ? await startCloudflareManagedRemoteTunnel({ binaryPath, token, hostname })
      : await startCloudflareManagedLocalTunnel({ binaryPath, configPath: trimmed(options.configPath), hostname });
    active = { controller, url: controller.publicUrl, mode };
    tunnelAuthController.setActiveTunnel({ tunnelId: crypto.randomUUID(), publicUrl: active.url, mode });
    const bootstrap = tunnelAuthController.issueBootstrapToken({
      ttlMs: positiveOr(options.connectTtlMs, BOOTSTRAP_TTL_MS),
      sessionTtlMs: positiveOr(options.sessionTtlMs, SESSION_TTL_MS),
    });

    return {
      ok: true,
      url: active.url,
      mode,
      provider: 'cloudflare',
      connectUrl: `${active.url}/connect?t=${encodeURIComponent(bootstrap.token)}`,
      bootstrapExpiresAt: bootstrap.expiresAt,
      ...(revoked ? {
        replacedTunnel: true,
        replaced: { mode: previousMode },
        revokedBootstrapCount: revoked.revokedBootstrapCount,
        invalidatedSessionCount: revoked.invalidatedSessionCount,
      } : {}),
    };
  };

  return { getStatus, check, start, stop };
};
