import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { writeFileAtomic } from '../fs/atomic-write.js';

/** Reads a JSON file; a missing one is null. A damaged one throws, so nothing is saved over it. */
const readJson = async (file) => {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const isKeyPair = (value) => Boolean(value?.privateJwk && value.publicJwk);

const createKeyPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { privateJwk: privateKey.export({ format: 'jwk' }), publicJwk: publicKey.export({ format: 'jwk' }) };
};

/** The key order is part of the id, so it does not follow the file's. */
export const deriveServerId = ({ crv, kty, x, y }) =>
  createHash('sha256').update(JSON.stringify({ crv, kty, x, y })).digest('base64url');

/**
 * The id this server keeps for life. Paired devices pin it: they ask an
 * address for it on `/health` before they send their token there.
 *
 * It is the hash of a public key kept in `relay-identity.json`. That name, and
 * `relaySigningKey` in it, are older than their use here; another name would
 * give every server a new id. Installs from before that file have the key in
 * settings.json, which the UI rewrites without it, so it is copied on the
 * first read.
 */
export const createServerIdResolver = ({ dataDir }) => {
  const identityFile = join(dataDir, 'relay-identity.json');
  let resolving = null;

  const resolve = async () => {
    const stored = await readJson(identityFile);
    if (isKeyPair(stored?.relaySigningKey)) return deriveServerId(stored.relaySigningKey.publicJwk);

    const adopted = stored ? null : (await readJson(join(dataDir, 'settings.json')))?.relaySigningKey;
    const isAdopted = isKeyPair(adopted);
    if (!isAdopted) console.warn('[server-id] Making this server\'s id. Devices paired with an earlier one have to pair again.');
    const relaySigningKey = isAdopted ? adopted : createKeyPair();
    const saving = writeFileAtomic(identityFile, JSON.stringify({ ...stored, relaySigningKey }, null, 2));
    // An adopted key stays readable where it is, and is copied next time.
    await (isAdopted ? saving.catch(() => {}) : saving);
    return deriveServerId(relaySigningKey.publicJwk);
  };

  return {
    /** Rejects when the file cannot be read or written; the next call tries again. */
    getServerId() {
      resolving ??= resolve().catch((error) => {
        resolving = null;
        throw error;
      });
      return resolving;
    },
  };
};
