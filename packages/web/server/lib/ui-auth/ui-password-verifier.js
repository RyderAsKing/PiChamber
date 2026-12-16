import crypto from 'crypto';

// A UI password verifier lets a server check the UI password without being
// given the password itself. The CLI computes one when it starts a server,
// stores it in the instance run file instead of the password, and passes it
// to the server it relaunches on `restart` and `update`.
//
// Format: `scrypt1$<salt>$<hash>$<binding>`, salt and hash base64url, the
// binding hex or empty. The scrypt parameters are the ones UI auth uses for
// a plain-text password (Node defaults, N=16384, 64-byte key).
//
// The binding is the passkey password binding (HMAC-SHA256 of the password
// under the signing secret). A server given only the verifier cannot compute
// it, and without the same value it would drop every registered passkey on
// restart. It is not a login credential: the passkey store keeps the same
// value on disk.
export const UI_PASSWORD_VERIFIER_ENV = 'PICHAMBER_UI_PASSWORD_VERIFIER';

const VERIFIER_PREFIX = 'scrypt1';
const SALT_BYTES = 16;
const KEY_BYTES = 64;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const HEX = /^[0-9a-f]*$/;

export const normalizeUiPassword = (candidate) => {
  if (typeof candidate !== 'string') {
    return '';
  }
  return candidate.normalize().trim();
};

export const computeUiPasswordBinding = (secret, normalizedPassword) => (
  crypto.createHmac('sha256', secret).update(normalizedPassword).digest('hex')
);

export const deriveUiPasswordHash = (normalizedPassword, salt) => crypto.scryptSync(normalizedPassword, salt, KEY_BYTES);

// `bindingSecret` is the UI auth signing secret; without it the verifier
// carries no binding and the server derives one from the hash instead.
export const createUiPasswordVerifier = (password, { bindingSecret = null } = {}) => {
  const normalized = normalizeUiPassword(password);
  if (!normalized) {
    throw new Error('A UI password verifier needs a non-empty password.');
  }
  const salt = crypto.randomBytes(SALT_BYTES);
  const hash = deriveUiPasswordHash(normalized, salt);
  const binding = bindingSecret ? computeUiPasswordBinding(bindingSecret, normalized) : '';
  return [VERIFIER_PREFIX, salt.toString('base64url'), hash.toString('base64url'), binding].join('$');
};

// Returns `{ salt, hash, passwordBinding }`, or null when the value is not a
// well-formed verifier.
export const parseUiPasswordVerifier = (value) => {
  if (typeof value !== 'string') return null;
  const parts = value.trim().split('$');
  if (parts.length !== 4 || parts[0] !== VERIFIER_PREFIX) return null;
  const [, saltText, hashText, binding] = parts;
  if (!BASE64URL.test(saltText) || !BASE64URL.test(hashText) || !HEX.test(binding)) return null;
  const salt = Buffer.from(saltText, 'base64url');
  const hash = Buffer.from(hashText, 'base64url');
  if (salt.length < SALT_BYTES || hash.length !== KEY_BYTES) return null;
  if (binding.length !== 0 && binding.length !== 64) return null;
  return { salt, hash, passwordBinding: binding || null };
};

export const isUiPasswordVerifier = (value) => parseUiPasswordVerifier(value) !== null;
