import { isDesktopShell } from '@/lib/desktop';
import { LOCAL_HOST_ID, resolveDesktopHostIdentity, runtimeKeyForDesktopHost } from '@/lib/desktopCurrentHost';
import { connectToDesktopHost } from '@/lib/desktopHostConnection';
import {
  desktopHostsGet,
  desktopLocalClientTokenGet,
  getDesktopHostApiUrl,
  type DesktopHost,
} from '@/lib/desktopHosts';
import { getRuntimeBearerTokenSync, setRuntimeAuthApiBaseUrl } from '@/lib/runtime-auth';
import { getRuntimeApiBaseUrl, getRuntimeKey, switchRuntimeEndpoint } from '@/lib/runtime-switch';

const signInToLocalServer = async (localOrigin: string | null | undefined): Promise<void> => {
  const token = await desktopLocalClientTokenGet();
  const apiBaseUrl = localOrigin || getRuntimeApiBaseUrl();
  if (!token || !apiBaseUrl) return;
  if (getRuntimeKey() === LOCAL_HOST_ID && getRuntimeBearerTokenSync() === token) return;
  switchRuntimeEndpoint({ apiBaseUrl, clientToken: token, runtimeKey: LOCAL_HOST_ID });
};

/** Puts the token back on the address the last session left this window on. */
const reapplyToken = (host: DesktopHost): void => {
  const apiBaseUrl = getRuntimeApiBaseUrl() || getDesktopHostApiUrl(host);
  if (!host.clientToken) {
    // Nothing to sign in with, so nothing switches. URL tokens must still
    // come from this host: the window's injected base names the app's own
    // server, whose tokens this host rejects.
    setRuntimeAuthApiBaseUrl(apiBaseUrl);
  } else if (getRuntimeBearerTokenSync() !== host.clientToken) {
    connectToDesktopHost(host, apiBaseUrl);
  }
};

/**
 * Reconnects the last server, or else the default one, before SessionAuthGate
 * runs. A reload keeps the address and runtime key, but the token is only in
 * the desktop app's own storage; without it the gate asks for the password again.
 *
 * Safe to call unconditionally; it is a no-op outside the desktop app.
 */
export const restoreDesktopHost = async (): Promise<void> => {
  if (!isDesktopShell()) return;
  const config = await desktopHostsGet().catch(() => null);
  if (!config) return;
  const { hosts, defaultHostId, localOrigin } = config;
  const lastUsed = resolveDesktopHostIdentity({
    runtimeKey: getRuntimeKey(),
    apiBaseUrl: getRuntimeApiBaseUrl(),
    hosts,
    localOrigin,
  });
  if (lastUsed?.kind === 'local') return signInToLocalServer(localOrigin);
  const host = lastUsed?.host ?? hosts.find(({ id }) => id === defaultHostId);
  if (!host) return signInToLocalServer(localOrigin);
  if (getRuntimeKey() === runtimeKeyForDesktopHost(host)) reapplyToken(host);
  else connectToDesktopHost(host);
};
