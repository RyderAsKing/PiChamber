import { parsePairingConnectionPayload } from '@/lib/connectionPayload';
import {
  desktopInstallIdGet,
  getDesktopHostApiUrl,
  normalizeHostUrl,
  redactSensitiveUrl,
  type DesktopHost,
} from '@/lib/desktopHosts';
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

/** The token a server gives for the link's one-time secret, or null when this address does not work. */
const redeemAt = async (url: string, init: RequestInit): Promise<string | null> => {
  try {
    const response = await fetch(`${url}/api/client-auth/pairing/redeem`, init);
    const answer = response.ok ? ((await response.json()) as { clientToken?: unknown } | null) : null;
    return typeof answer?.clientToken === 'string' ? answer.clientToken.trim() || null : null;
  } catch {
    return null;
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

/** Redeems a pairing link at the first address that works. Fails with a message for the person. */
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

  for (const { url } of payload.candidates) {
    const token = await redeemAt(url, init);
    if (token) return { label: payload.label, token, url, serverId: await readServerId(url) };
  }
  throw new Error('Could not pair with that server. Check that it is running, or make a new link.');
};

/**
 * Saves a redeemed server. The same server paired again updates its row, known
 * by the reported server id or by its address. An address match with another
 * pinned identity is a different server at a reused address: its row and
 * credentials stay.
 */
export const withPairedDesktopHost = (
  hosts: DesktopHost[],
  { label, token, url, serverId }: Awaited<ReturnType<typeof redeemDesktopHostPairing>>,
): DesktopHost[] => {
  const existing = hosts.find((host) => host.serverId && serverId
    ? host.serverId === serverId
    : normalizeHostUrl(getDesktopHostApiUrl(host))?.replace(/\/+$/, '') === url);
  const pinnedServerId = existing?.serverId ?? serverId;
  const paired: DesktopHost = {
    ...existing,
    id: existing?.id ?? createBrowserUuid(),
    label: label || existing?.label || redactSensitiveUrl(url),
    url,
    apiUrl: url,
    clientToken: token,
    ...(pinnedServerId && { serverId: pinnedServerId }),
  };
  return existing ? hosts.map((host) => (host === existing ? paired : host)) : [paired, ...hosts];
};
