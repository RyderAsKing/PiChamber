import { isRecord } from './isRecord';

const MAX_PAIRING_PAYLOAD_LENGTH = 16_384;

// A pairing candidate is one address of the server: health-check it, then redeem
// the one-time `secret` there. `tailscale` marks a Tailscale serve/funnel URL
// (tailnet or public) so clients can label it. Parsers drop types they do not
// know, so links of newer and older versions still open by their other addresses.
export type PairingEndpointCandidate = {
  type: 'lan' | 'tunnel' | 'tailscale';
  url: string;
  priority?: number;
  /** Present on `tailscale` candidates: 'private' (tailnet serve) or 'public' (funnel). */
  mode?: 'private' | 'public';
};

export type PairingConnectionPayload = {
  v: 2;
  pairingId: string;
  secret: string;
  label?: string;
  fingerprint?: string;
  expiresAt?: string;
  candidates: PairingEndpointCandidate[];
};

export const base64UrlEncode = (value: string): string => {
  const binary = Array.from(new TextEncoder().encode(value), (byte) => String.fromCharCode(byte)).join('');
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const base64UrlDecode = (value: string): string => {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
};

/** The http(s) address without its fragment or closing slashes. */
const parseUrl = (value: unknown): string | null => {
  try {
    const parsed = new URL(trimmedText(value));
    parsed.hash = '';
    return /^https?:$/.test(parsed.protocol) ? parsed.toString().replace(/\/+$/, '') : null;
  } catch {
    return null;
  }
};

const trimmedText = (value: unknown): string => typeof value === 'string' ? value.trim() : '';

const normalizePairingCandidate = (value: unknown): PairingEndpointCandidate | null => {
  if (!isRecord(value)) return null;
  const { type, mode, priority } = value;
  if (type !== 'lan' && type !== 'tunnel' && type !== 'tailscale') return null;
  const url = parseUrl(value.url);
  if (!url) return null;
  return {
    type,
    url,
    ...(type === 'tailscale' && (mode === 'private' || mode === 'public') ? { mode } : {}),
    ...(typeof priority === 'number' && Number.isFinite(priority) ? { priority } : {}),
  };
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
