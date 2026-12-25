import { invokeDesktop } from '@/lib/desktop';
import { runtimeKeyForDesktopHost } from '@/lib/desktopCurrentHost';
import { getDesktopHostApiUrl, type DesktopHost } from '@/lib/desktopHosts';
import { switchRuntimeEndpoint } from '@/lib/runtime-switch';

export type HostProbeResult = {
  status: 'ok' | 'auth' | 'update-recommended' | 'incompatible' | 'wrong-service' | 'unreachable';
  latencyMs: number;
};

/** Whether a PiChamber server this app can use answered, signed in or not. */
export const isHostReached = ({ status }: HostProbeResult): boolean =>
  status !== 'unreachable' && status !== 'wrong-service' && status !== 'incompatible';

/**
 * Asks a host from the main process. That checks the expected server identity
 * before it sends the token: a re-leased LAN address may belong to another
 * machine by now.
 */
export const probeDesktopHost = async (host: DesktopHost): Promise<HostProbeResult> => {
  const answer = await invokeDesktop<HostProbeResult>('desktop_host_probe', {
    url: getDesktopHostApiUrl(host),
    clientToken: host.clientToken,
    requestHeaders: host.requestHeaders,
    expectedServerId: host.serverId,
  }).catch(() => null);
  return answer ? { status: answer.status, latencyMs: answer.latencyMs } : { status: 'unreachable', latencyMs: 0 };
};

/** Moves this window to a host. */
export const connectToDesktopHost = (host: DesktopHost, url = getDesktopHostApiUrl(host)): void => {
  switchRuntimeEndpoint({
    apiBaseUrl: url,
    clientToken: host.clientToken || null,
    requestHeaders: host.requestHeaders || null,
    runtimeKey: runtimeKeyForDesktopHost(host),
  });
};
