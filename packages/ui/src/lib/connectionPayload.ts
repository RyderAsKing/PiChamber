import { isRecord } from './isRecord';

const MAX_PAIRING_PAYLOAD_LENGTH = 16_384;

// A pairing candidate is one way to reach the host's HTTP API. `type`
// discriminates the transport:
//   - lan / tunnel / tailscale: reach `url` directly (health-check, then redeem over fetch).
//   - relay: no reachable URL — open the E2EE relay tunnel to `serverId` via
//     `relayUrl`, trusting `hostEncPubJwk`, then redeem over the tunnel.
// The `tailscale` type marks a Tailscale serve/funnel URL (tailnet or public)
// so new clients can label it; it is redeemed exactly like a direct URL.
// Backward compatibility: parsers drop unknown candidate types, so old
// clients ignore `tailscale` candidates and use the remaining ones.
// The one-time pairing `secret` (payload level) is the single auth credential,
// redeemed over whichever transport connects first. Relay carries no embedded
// bearer token — that is the v1 sin this format replaces.
export type PairingDirectCandidate = {
  type: 'lan' | 'tunnel' | 'tailscale';
  url: string;
  priority?: number;
  /** Present on `tailscale` candidates: 'private' (tailnet serve) or 'public' (funnel). */
  mode?: 'private' | 'public';
};

export type PairingRelayCandidate = {
  type: 'relay';
  relayUrl: string;
  serverId: string;
  hostEncPubJwk: JsonWebKey;
  // One-time relay-infrastructure authorization. Reserved: the v1 relay worker
  // ignores it (E2EE + the pairing secret are the actual gates). Plumbed for
  // future relay-side per-device/traffic control. Never persisted.
  grant?: string;
  priority?: number;
};

export type PairingEndpointCandidate = PairingDirectCandidate | PairingRelayCandidate;

export type PairingConnectionPayload = {
  v: 2;
  pairingId: string;
  secret: string;
  label?: string;
  fingerprint?: string;
  expiresAt?: string;
  candidates: PairingEndpointCandidate[];
};

const base64UrlEncode = (value: string): string => {
  const binary = Array.from(new TextEncoder().encode(value), (byte) => String.fromCharCode(byte)).join('');
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const base64UrlDecode = (value: string): string => {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
};

/** The address without its fragment, if it uses one of these schemes. */
const parseUrl = (value: unknown, protocols: string[]): string | null => {
  try {
    const parsed = new URL(trimmedText(value));
    parsed.hash = '';
    return protocols.includes(parsed.protocol) ? parsed.toString() : null;
  } catch {
    return null;
  }
};

const trimmedText = (value: unknown): string => typeof value === 'string' ? value.trim() : '';

// EC P-256 public JWK (the relay E2EE trust anchor). Strict: only the four
// public-key members are retained; a private `d` or any other member is dropped.
const normalizeEcPublicJwk = (value: unknown): JsonWebKey | null => {
  if (!isRecord(value) || value.kty !== 'EC' || value.crv !== 'P-256') return null;
  const { x, y } = value;
  return typeof x === 'string' && x && typeof y === 'string' && y ? { kty: 'EC', crv: 'P-256', x, y } : null;
};

const normalizePairingCandidate = (value: unknown): PairingEndpointCandidate | null => {
  if (!isRecord(value)) return null;
  const { type, mode } = value;
  const priority = typeof value.priority === 'number' && Number.isFinite(value.priority) ? { priority: value.priority } : {};

  if (type === 'lan' || type === 'tunnel' || type === 'tailscale') {
    const url = parseUrl(value.url, ['http:', 'https:'])?.replace(/\/+$/, '');
    if (!url) return null;
    return { type, url, ...(type === 'tailscale' && (mode === 'private' || mode === 'public') ? { mode } : {}), ...priority };
  }

  if (type === 'relay') {
    // The relay's path is part of its address (`/ws`), so its end is kept as it is.
    const relayUrl = parseUrl(value.relayUrl, ['ws:', 'wss:']);
    const serverId = trimmedText(value.serverId);
    const hostEncPubJwk = normalizeEcPublicJwk(value.hostEncPubJwk);
    const grant = trimmedText(value.grant);
    if (!relayUrl || !serverId || !hostEncPubJwk) return null;
    return { type, relayUrl, serverId, hostEncPubJwk, ...(grant ? { grant } : {}), ...priority };
  }

  return null;
};

const normalizePairingPayload = (value: unknown): PairingConnectionPayload | null => {
  if (!isRecord(value) || value.v !== 2 || !Array.isArray(value.candidates)) return null;
  const payload = buildPairingConnectionPayload({
    pairingId: trimmedText(value.pairingId),
    secret: trimmedText(value.secret),
    label: trimmedText(value.label),
    fingerprint: trimmedText(value.fingerprint),
    expiresAt: trimmedText(value.expiresAt),
    candidates: value.candidates.map(normalizePairingCandidate).filter((candidate) => candidate !== null),
  });
  if (!payload.pairingId || !payload.secret || payload.candidates.length === 0) return null;
  // A date that cannot be read is NaN, which counts as expired.
  if (payload.expiresAt && !(Date.parse(payload.expiresAt) > Date.now())) return null;
  return payload;
};

export const buildPairingConnectionPayload = (input: Omit<PairingConnectionPayload, 'v'>): PairingConnectionPayload => ({
  v: 2,
  pairingId: input.pairingId.trim(),
  secret: input.secret.trim(),
  ...(input.label?.trim() ? { label: input.label.trim() } : {}),
  ...(input.fingerprint?.trim() ? { fingerprint: input.fingerprint.trim() } : {}),
  ...(input.expiresAt?.trim() ? { expiresAt: input.expiresAt.trim() } : {}),
  candidates: input.candidates,
});

export const encodePairingConnectionPayload = (payload: PairingConnectionPayload): string => {
  const normalized = normalizePairingPayload(payload);
  if (!normalized) throw new Error('Invalid pairing connection payload');
  return `pichamber://connect?v=2&p=${base64UrlEncode(JSON.stringify(normalized))}`;
};

/**
 * Reads a pairing link without the URL API: old Android WebViews (114) resolve
 * `pichamber://connect` to an empty host and would refuse a valid link.
 */
export const parsePairingConnectionPayload = (value: string): PairingConnectionPayload | null => {
  const trimmed = value.trim();
  if (trimmed.length > MAX_PAIRING_PAYLOAD_LENGTH) return null;
  const query = /^pichamber:\/\/connect\/?\?([^#]*)/i.exec(trimmed)?.[1];
  const params = new URLSearchParams(query);
  if (params.get('v') !== '2') return null;
  try {
    return normalizePairingPayload(JSON.parse(base64UrlDecode(params.get('p') ?? '')));
  } catch {
    return null;
  }
};
