import { isDesktopShell } from '@/lib/desktop';
import { LOCAL_HOST_ID, resolveDesktopHostIdentity, runtimeKeyForDesktopHost } from '@/lib/desktopCurrentHost';
import { connectDirect, connectRelay, isHostReached, probeDirect } from '@/lib/desktopHostConnection';
import {
  desktopHostsGet,
  desktopLocalClientTokenGet,
  getDesktopHostApiUrl,
  locationMatchesHost,
  type DesktopHost,
} from '@/lib/desktopHosts';
import { getRuntimeBearerTokenSync, setRuntimeAuthApiBaseUrl } from '@/lib/runtime-auth';
import { getRuntimeApiBaseUrl, getRuntimeKey, switchRuntimeEndpoint } from '@/lib/runtime-switch';

// How long the stored direct address keeps startup to itself before the relay
// takes over. A live LAN server answers well inside this window; a dead one
// must not stall startup for the probe's full timeout.
const DIRECT_PROBE_HEADSTART_MS = 1_500;

const signInToLocalServer = async (localOrigin: string | null | undefined): Promise<void> => {
  const token = await desktopLocalClientTokenGet();
  const apiBaseUrl = localOrigin || getRuntimeApiBaseUrl();
  if (!token || !apiBaseUrl) return;
  if (getRuntimeKey() === LOCAL_HOST_ID && getRuntimeBearerTokenSync() === token) return;
  switchRuntimeEndpoint({ apiBaseUrl, clientToken: token, runtimeKey: LOCAL_HOST_ID });
};

/** Puts the token back on the direct address the last session left this window on. */
const reapplyToken = (host: DesktopHost): void => {
  const apiBaseUrl = getRuntimeApiBaseUrl() || getDesktopHostApiUrl(host);
  if (!host.clientToken) {
    // Nothing to sign in with, so nothing switches. URL tokens must still
    // come from this host: the window's injected base names the app's own
    // server, whose tokens this host rejects.
    setRuntimeAuthApiBaseUrl(apiBaseUrl);
  } else if (getRuntimeBearerTokenSync() !== host.clientToken) {
    connectDirect(host, apiBaseUrl);
  }
};

/**
 * Reconnects the last server before SessionAuthGate runs, or the given one.
 * A reload keeps the address and runtime key, but the token is only in the
 * desktop app's own storage; without it the gate asks for the password again.
 *
 * Safe to call unconditionally; it is a no-op outside the desktop app.
 */
export const restoreDesktopRelayRuntime = async (targetHostId?: string): Promise<void> => {
  if (!isDesktopShell()) return;
  const config = await desktopHostsGet().catch(() => null);
  if (!config) return;
  const { hosts, defaultHostId, localOrigin } = config;
  const findHost = (id: string | null) => hosts.find((entry) => entry.id === id);

  let host = findHost(targetHostId ?? null);
  if (!host) {
    if (targetHostId) return;
    const lastUsed = resolveDesktopHostIdentity({
      runtimeKey: getRuntimeKey(),
      apiBaseUrl: getRuntimeApiBaseUrl(),
      hosts,
      localOrigin,
    });
    host = lastUsed?.kind === 'host' ? lastUsed.host : lastUsed ? undefined : findHost(defaultHostId);
  }
  if (!host) return signInToLocalServer(localOrigin);

  const isCurrent = () => getRuntimeKey() === runtimeKeyForDesktopHost(host);
  if (isCurrent()) {
    const isOnDirect = Boolean(host.apiUrl && locationMatchesHost(getRuntimeApiBaseUrl(), host.apiUrl));
    if (isOnDirect || !host.relay) reapplyToken(host);
    else connectRelay(host);
    return;
  }
  if (!host.relay) return connectDirect(host);
  if (!host.apiUrl) return connectRelay(host);

  const probe = probeDirect(host).then(isHostReached);
  const isReached = await Promise.race([
    probe,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), DIRECT_PROBE_HEADSTART_MS)),
  ]);
  if (isReached) return connectDirect(host);
  connectRelay(host);
  if (isReached !== null) return;
  // The address may still answer after its head start; startup does not wait for it.
  void probe.then((isLate) => {
    if (isLate && isCurrent()) connectDirect(host);
  });
};
