import crypto from 'crypto';
import fs from 'fs';
import { resolvePiChamberDataDir, resolvePiChamberDataPath } from '../pichamber-data-dir.js';

// The UI auth signing secret: PICHAMBER_JWT_SECRET, else the persisted
// `jwt-secret` file in the data directory, created on first use. Shared by
// the server's UI auth and the CLI, which needs it to compute the passkey
// binding it stores in a password verifier (see ui-password-verifier.js).
// `onCreated` reports a newly written file; the CLI passes a no-op so its
// --json and --quiet output stay clean.
function getOrCreateJwtSecret({ onCreated = (file) => console.log('[JWT] Generated and persisted new secret to', file) } = {}) {
  const envSecret = process.env.PICHAMBER_JWT_SECRET;
  if (envSecret) {
    return new TextEncoder().encode(envSecret);
  }

  const secretFile = resolvePiChamberDataPath('jwt-secret');
  try {
    if (fs.existsSync(secretFile)) {
      return new TextEncoder().encode(fs.readFileSync(secretFile, 'utf8').trim());
    }
  } catch (e) {
    console.warn('[JWT] Failed to read secret file:', e.message);
  }

  const secret = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(resolvePiChamberDataDir(), { recursive: true });
    // Exclusive create: a concurrent server creating its first secret at the
    // same instant re-reads the winner instead of overwriting it.
    try {
      fs.writeFileSync(secretFile, secret, { mode: 0o600, flag: 'wx' });
      onCreated(secretFile);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      return new TextEncoder().encode(fs.readFileSync(secretFile, 'utf8').trim());
    }
  } catch (e) {
    console.warn('[JWT] Failed to persist secret:', e.message);
  }

  return new TextEncoder().encode(secret);
}

function persistJwtSecret(secret) {
  if (process.env.PICHAMBER_JWT_SECRET) {
    const error = new Error('Global sign-out is unavailable while PICHAMBER_JWT_SECRET is set');
    error.statusCode = 400;
    throw error;
  }

  fs.mkdirSync(resolvePiChamberDataDir(), { recursive: true });
  fs.writeFileSync(resolvePiChamberDataPath('jwt-secret'), secret, { mode: 0o600 });
  return new TextEncoder().encode(secret);
}

export { getOrCreateJwtSecret, persistJwtSecret };
