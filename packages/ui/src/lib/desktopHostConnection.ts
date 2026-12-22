import { invokeDesktop } from '@/lib/desktop';
import { runtimeKeyForDesktopHost } from '@/lib/desktopCurrentHost';
import {
  desktopHostsGet,
  getDesktopHostApiUrl,
  normalizeHostUrl,
  updateDesktopHosts,
  type DesktopHost,
} from '@/lib/desktopHosts';
import { adoptRelayTunnel } from '@/lib/relay/runtime-tunnel';
import { createRelayTunnelClient, type RelayTunnelClient } from '@/lib/relay/tunnel-client';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeKey, switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { withDeadline } from '@/lib/withDeadline';

// Let the bootstrap traffic after a switch settle before the background refresh.
const ADDRESS_REFRESH_DELAY_MS = 5_000;
// A relay that lost its host leaves a tunnel connecting forever.
const RELAY_PROBE_TIMEOUT_MS = 8_000;

export type HostProbeResult = {
  status: 'ok' | 'auth' | 'update-recommended' | 'incompatible' | 'wrong-service' | 'unreachable';
  latencyMs: number;
  /** Set when the answer came through the relay. */
  via?: 'relay';
};

const UNREACHABLE: HostProbeResult = { status: 'unreachable', latencyMs: 0 };

/** Whether a PiChamber server this app can use answered, signed in or not. */
export const isHostReached = ({ status }: HostProbeResult): boolean =>
  status !== 'unreachable' && status !== 'wrong-service' && status !== 'incompatible';

/**
 * Asks a host over its direct address, from the main process. That checks the
 * expected server identity before it sends the token: a re-leased LAN address
 * may belong to another machine by now.
 */
export const probeDirect = async (host: DesktopHost, url = getDesktopHostApiUrl(host)): Promise<HostProbeResult> => {
  const answer = await invokeDesktop<HostProbeResult>('desktop_host_probe', {
    url,
    clientToken: host.clientToken,
    requestHeaders: host.requestHeaders,
    expectedServerId: host.serverId ?? host.relay?.serverId,
  }).catch(() => null);
  return answer ? { status: answer.status, latencyMs: answer.latencyMs } : UNREACHABLE;
};

/** The tunnel is still open when the host signed this app in; every other outcome closes it. */
const probeRelay = async (
  { relay, requestHeaders, clientToken }: DesktopHost,
): Promise<{ result: HostProbeResult; tunnel?: RelayTunnelClient }> => {
  const tunnel = createRelayTunnelClient(relay!);
  const startedAt = Date.now();
  const ask = (path: string, headers?: Headers) =>
    withDeadline(RELAY_PROBE_TIMEOUT_MS, (signal) => tunnel.fetch(path, { headers, signal }));
  const probe = async (): Promise<HostProbeResult> => {
    if (!(await ask('/health')).ok) return UNREACHABLE;
    const headers = new Headers(requestHeaders);
    headers.set('Accept', 'application/json');
    headers.delete('Authorization');
    if (clientToken) headers.set('Authorization', `Bearer ${clientToken}`);
    const session = await ask('/auth/session', headers);
    const latencyMs = Date.now() - startedAt;
    if (session.status === 401 || session.status === 403) return { status: 'auth', latencyMs };
    return session.ok ? { status: 'ok', latencyMs, via: 'relay' } : UNREACHABLE;
  };
  const result = await probe().catch(() => UNREACHABLE);
  if (result.status === 'ok') return { result, tunnel };
  tunnel.close();
  return { result };
};

/**
 * Whether a host answers: its direct address first, then its relay, which
 * counts for a host with both only when it signs this app in. A tunnel in the
 * answer is open and the caller's to use or close.
 */
export const reachDesktopHost = async (host: DesktopHost): ReturnType<typeof probeRelay> => {
  if (!host.relay) return { result: await probeDirect(host) };
  if (!host.apiUrl) return probeRelay(host);
  const direct = await probeDirect(host);
  if (isHostReached(direct)) return { result: direct };
  const relayed = await probeRelay(host);
  return relayed.tunnel ? relayed : { result: direct };
};

export const probeDesktopHost = async (host: DesktopHost): Promise<HostProbeResult> => {
  const { result, tunnel } = await reachDesktopHost(host);
  tunnel?.close();
  return result;
};

/** Moves this window to a host's direct address. */
export const connectDirect = (host: DesktopHost, url = getDesktopHostApiUrl(host)): void => {
  switchRuntimeEndpoint({
    apiBaseUrl: url,
    clientToken: host.clientToken || null,
    requestHeaders: host.requestHeaders || null,
    runtimeKey: runtimeKeyForDesktopHost(host),
  });
};

/** Moves this window to a host over its relay, on the probe's tunnel when it left one open. */
export const connectRelay = (host: DesktopHost, tunnel?: RelayTunnelClient): void => {
  if (tunnel) adoptRelayTunnel(host.relay!, tunnel);
  switchRuntimeEndpoint({
    apiBaseUrl: window.location.origin,
    clientToken: host.clientToken || null,
    runtimeKey: runtimeKeyForDesktopHost(host),
    relay: host.relay,
  });
  window.setTimeout(() => void refreshDirectAddress(host.id).catch(() => undefined), ADDRESS_REFRESH_DELAY_MS);
};

const sameAddress = (left: string, right: string): boolean => new URL(left).href === new URL(right).href;

/** The direct addresses a server reports: its LAN and public ones, or only without those its Tailscale ones. */
const readReportedUrls = (candidates: unknown): string[] => {
  const reported = (Array.isArray(candidates) ? candidates : []) as Array<{ type?: unknown; url?: unknown } | null>;
  const urlsOf = (...types: unknown[]) => reported.flatMap((entry) => {
    const url = types.includes(entry?.type) && typeof entry?.url === 'string' ? normalizeHostUrl(entry.url) : null;
    return url ? [url] : [];
  });
  const urls = urlsOf('lan', 'tunnel');
  return [...new Set(urls.length > 0 ? urls : urlsOf('tailscale'))];
};

let refreshInFlight = false;

/**
 * While a host is reached over its relay, asks it for its CURRENT direct
 * addresses, and saves and moves to the first that answers as the same
 * server. The runtime key stays the same, so only the transport changes.
 *
 * It only rewrites the address of an already trusted host, as told by that
 * host over the tunnel pinned to its key, so nobody has to confirm it. A
 * saved https address is never replaced: it does not move with DHCP, and the
 * server may not know its own public hostname.
 */
const refreshDirectAddress = async (hostId: string): Promise<void> => {
  const isCurrent = () => getRuntimeKey() === `host:${hostId}`;
  if (refreshInFlight || !isCurrent()) return;
  refreshInFlight = true;
  try {
    const host = (await desktopHostsGet()).hosts.find((entry) => entry.id === hostId);
    if (!host?.relay || host.apiUrl?.startsWith('https://')) return;

    const response = await runtimeFetch('/api/client-auth/connection/candidates');
    const answer = response.ok
      ? ((await response.json()) as { serverId?: unknown; candidates?: unknown } | null)
      : null;
    // Only the server this host is pinned to may say where it is.
    if (answer?.serverId !== host.relay.serverId) return;
    const saved = host.apiUrl;
    const isSaved = (url: string) => Boolean(saved && sameAddress(url, saved));
    const urls = readReportedUrls(answer.candidates).sort((a, b) => Number(isSaved(b)) - Number(isSaved(a)));

    const save = async (url: string) => {
      if (isSaved(url)) return;
      await updateDesktopHosts(({ hosts }) => ({
        hosts: hosts.map((entry) =>
          entry.id === hostId && entry.apiUrl === saved ? { ...entry, apiUrl: url } : entry),
      })).catch(() => undefined);
    };

    for (const url of urls) {
      if (!isHostReached(await probeDirect(host, url))) continue;
      await save(url);
      if (isCurrent()) connectDirect(host, url);
      return;
    }
    // Nothing answered, as away from the server's network: still learn a moved
    // LAN address for the next start. Never an unverified https one: it stops
    // later refreshes, so a down public URL would hide a working LAN address.
    if (urls[0]?.startsWith('http://')) await save(urls[0]);
  } finally {
    refreshInFlight = false;
  }
};
