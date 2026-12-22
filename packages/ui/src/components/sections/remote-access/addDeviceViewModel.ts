import type { PairingEndpointCandidate } from '@/lib/connectionPayload';
import type { PairingTransports } from '@/lib/api/types';

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
};

const isLoopbackHost = (host: string): boolean =>
  host === 'localhost' || host.endsWith('.localhost') || host.startsWith('127.') || ['::1', '::', '0.0.0.0'].includes(host);

/** Whether a code would hold an address another device can reach. A public URL set to loopback is none. */
export const isReachable = (transports: PairingTransports): boolean =>
  Boolean(transports.lan)
  || transports.relayAvailable
  || Boolean(transports.tailscale?.available && transports.tailscale.url)
  || [transports.publicUrl, transports.requestUrl].some((url) => {
    const host = hostOf(url ?? '');
    return host !== '' && !isLoopbackHost(host);
  });

/**
 * The routes a code carries, best known name first. The configured public URL,
 * or else an https address (`tunnel`, such as a reverse proxy's), is the public
 * one; any other direct address is on the local network.
 */
export const getIncludedRoutes = (candidates: PairingEndpointCandidate[], publicUrl?: string | null): string[] => {
  const direct = candidates.flatMap((candidate) => (candidate.type === 'lan' || candidate.type === 'tunnel' ? [candidate] : []));
  const publicOne = direct.find(({ url }) => url === publicUrl) ?? direct.find(({ type }) => type === 'tunnel');
  const local = direct.find((candidate) => candidate.type === 'lan' && candidate !== publicOne);
  const tailscale = candidates.find((candidate) => candidate.type === 'tailscale');
  return [
    ...(publicOne ? [`Public address · ${hostOf(publicOne.url)}`] : []),
    ...(local ? [`Local network · ${hostOf(local.url)}`] : []),
    ...(tailscale ? [`Tailscale · ${'mode' in tailscale && tailscale.mode === 'public' ? 'Public' : 'Private'}`] : []),
    ...(candidates.some(({ type }) => type === 'relay') ? ['Relay · works away from home'] : []),
  ];
};

/** "Expires in 9:42". */
export const formatPairingCountdown = (msRemaining: number): string => {
  const seconds = Math.floor(msRemaining / 1000);
  return `Expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/** The countdown for a screen reader, which must not hear every second: it changes each minute, then in the last ten seconds. */
export const announcePairingCountdown = (msRemaining: number): string => {
  if (msRemaining <= 10_000) return formatPairingCountdown(msRemaining);
  const minutes = Math.ceil(msRemaining / 60_000);
  return minutes === 1 ? 'Expires in less than a minute' : `Expires in less than ${minutes} minutes`;
};
