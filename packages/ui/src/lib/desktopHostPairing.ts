import { parsePairingConnectionPayload, type PairingEndpointCandidate } from '@/lib/connectionPayload';
import {
  desktopInstallIdGet,
  normalizeHostUrl,
  redactSensitiveUrl,
  type DesktopHost,
  type DesktopHostRelay,
} from '@/lib/desktopHosts';
import { createRelayTunnelClient } from '@/lib/relay/tunnel-client';
import { createBrowserUuid } from '@/lib/uuid';
import { withDeadline } from '@/lib/withDeadline';

const HEALTH_PIN_TIMEOUT_MS = 5_000;

const desktopPlatformName = (): string | undefined => {
  const ua = navigator.userAgent;
  if (/Macintosh|Mac OS X/i.test(ua)) return 'macos';
  if (/Windows/i.test(ua)) return 'windows';
  if (/Linux/i.test(ua)) return 'linux';
  return undefined;
};

/** The token a server gives for the link's one-time secret, or null when this way in does not work. */
const redeemOver = async (candidate: PairingEndpointCandidate, init: RequestInit): Promise<string | null> => {
  const path = '/api/client-auth/pairing/redeem';
  const tunnel = candidate.type === 'relay' ? createRelayTunnelClient(candidate) : null;
  try {
    const response = await (candidate.type === 'relay' ? tunnel!.fetch(path, init) : fetch(`${candidate.url}${path}`, init));
    const answer = response.ok ? ((await response.json()) as { clientToken?: unknown } | null) : null;
    return typeof answer?.clientToken === 'string' ? answer.clientToken.trim() || null : null;
  } catch {
    return null;
  } finally {
    tunnel?.close();
  }
};

/**
 * Who the server says it is, from a credential-free /health read; null when it
 * does not say. Plain fetch without credentials: this origin is not adopted
 * yet. The deadline keeps a black-holed address from hanging the pairing.
 */
const readServerId = (url: string): Promise<string | null> =>
  withDeadline(HEALTH_PIN_TIMEOUT_MS, async (signal) => {
    const health = await fetch(`${url}/health`, {
      headers: { Accept: 'application/json' },
      signal,
      credentials: 'omit',
    });
    const answer = health.ok ? ((await health.json()) as { serverId?: unknown } | null) : null;
    return typeof answer?.serverId === 'string' ? answer.serverId.trim() || null : null;
  }).catch(() => null);

/** Redeems a pairing link over the first way in that works. Fails with a message for the person. */
export const redeemDesktopHostPairing = async (link: string) => {
  const payload = parsePairingConnectionPayload(link);
  if (!payload) throw new Error('Invalid PiChamber connection link.');

  const installId = await desktopInstallIdGet();
  const init: RequestInit = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      pairingId: payload.pairingId,
      secret: payload.secret,
      clientLabel: payload.label || 'PiChamber Desktop',
      clientKind: 'desktop',
      deviceName: 'PiChamber Desktop',
      devicePlatform: desktopPlatformName(),
      ...(installId && { dedupeKey: `desktop:${installId}` }),
    }),
  };

  const direct = payload.candidates.flatMap((candidate) => (candidate.type === 'relay' ? [] : [candidate]));
  const relays = payload.candidates.flatMap((candidate) => (candidate.type === 'relay' ? [candidate] : []));
  for (const candidate of [...direct, ...relays]) {
    const token = await redeemOver(candidate, init);
    if (!token) continue;
    const viaRelay = candidate.type === 'relay' ? candidate : relays[0];
    const relay: DesktopHostRelay | undefined = viaRelay && {
      relayUrl: viaRelay.relayUrl,
      serverId: viaRelay.serverId,
      hostEncPubJwk: viaRelay.hostEncPubJwk,
    };
    return {
      label: payload.label,
      token,
      relay,
      directUrl: candidate.type === 'relay' ? direct[0]?.url : candidate.url,
      serverId: candidate.type === 'relay' ? null : await readServerId(candidate.url),
    };
  }
  throw new Error('Could not pair with that server. Check that it is running, or make a new link.');
};

/**
 * Saves a redeemed server. The same server paired again over another
 * transport updates its row, known by the relay's or the reported server id,
 * or by its address. An address match with another pinned identity is a
 * different server at a reused address: its row and credentials stay.
 */
export const withPairedDesktopHost = (
  hosts: DesktopHost[],
  { label, token, relay, directUrl, serverId }: Awaited<ReturnType<typeof redeemDesktopHostPairing>>,
): DesktopHost[] => {
  const url = directUrl || `relay://${relay!.serverId}`;
  const isPaired = (id?: string) => Boolean(id) && (id === relay?.serverId || id === serverId);
  const existing = hosts.find((host) =>
    isPaired(host.serverId)
    || isPaired(host.relay?.serverId)
    || (!relay && !host.relay && !(host.serverId && serverId)
      && normalizeHostUrl(host.apiUrl || host.url)?.replace(/\/+$/, '') === url));
  const pinnedServerId = existing?.serverId ?? serverId;
  const paired: DesktopHost = {
    ...existing,
    id: existing?.id ?? createBrowserUuid(),
    label: label || existing?.label || redactSensitiveUrl(url),
    url,
    apiUrl: directUrl,
    clientToken: token,
    ...(relay && { relay }),
    ...(pinnedServerId && { serverId: pinnedServerId }),
  };
  return existing ? hosts.map((host) => (host === existing ? paired : host)) : [paired, ...hosts];
};
