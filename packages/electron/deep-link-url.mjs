// Reads `pichamber://` links. Anything that is not exactly a known shape is null.

import { normalizeHostUrl, text } from './host-records.mjs';

const PROTOCOL = 'pichamber:';
const CANDIDATE_TYPES = ['lan', 'tunnel', 'tailscale', 'relay'];

export const isDeepLink = (value) => typeof value === 'string' && value.startsWith(`${PROTOCOL}//`);

/** `{ type, value, url }` of `pichamber://<type>/<value>`. */
export const parseDeepLink = (raw) => {
  try {
    const url = new URL(raw);
    if (url.protocol !== PROTOCOL || !url.hostname) return null;
    const value = decodeURIComponent(url.pathname.split('/').filter(Boolean).join('/'));
    return { type: url.hostname, value, url };
  } catch {
    return null;
  }
};

/** Payload of a `pichamber://connect?v=2&p=…` pairing link that has not expired. */
export const parsePairingLink = (url) => {
  if (url.searchParams.get('v') !== '2') return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(url.searchParams.get('p') || '', 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const pairingId = text(payload?.pairingId);
  const secret = text(payload?.secret);
  if (payload?.v !== 2 || !pairingId || !secret) return null;
  const expiresAt = text(payload.expiresAt);
  if (expiresAt && !(Date.parse(expiresAt) > Date.now())) return null;

  const candidates = (Array.isArray(payload.candidates) ? payload.candidates : [])
    .map((candidate) => ({
      type: candidate?.type,
      url: normalizeHostUrl(candidate?.url),
      priority: Number.isFinite(candidate?.priority) ? candidate.priority : 100,
    }))
    .filter(({ type, url: candidateUrl }) => CANDIDATE_TYPES.includes(type) && candidateUrl)
    .sort((left, right) => left.priority - right.priority);
  if (candidates.length === 0) return null;
  return {
    pairingId,
    secret,
    label: text(payload.label) || 'PiChamber',
    fingerprint: text(payload.fingerprint),
    candidates,
  };
};
