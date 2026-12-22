// What a relay address in a pairing link names: the server's id, from its
// signing key (signing-key.js), and the public half of its encryption key,
// which a client uses to check that it talks to this server. PiChamber has no
// relay host that answers there. Both keypairs are in the host-local
// `<dataDir>/relay-identity.json` (see `identity-store.js`), never in
// settings.json, which is portable between hosts and rewritten by the UI.

import { deriveServerId, getOrCreateSigningPublicJwk } from './signing-key.js';

const isJwkPair = (value) => Boolean(value && typeof value === 'object' && value.privateJwk && value.publicJwk);

/**
 * @param {{
 *   crypto: typeof import('node:crypto'),
 *   readSettingsFromDiskMigrated: () => Promise<object>,
 *   writeSettingsToDisk: (settings: object) => Promise<void>,
 *   readSettingsStrict?: () => Promise<object>,
 * }} deps
 */
export const createRelayIdentityRuntime = (deps) => {
  const { crypto, readSettingsFromDiskMigrated, writeSettingsToDisk, readSettingsStrict } = deps;

  let cachedIdentity = null;

  const getOrCreateEncryptionKeypair = async () => {
    const settings = await readSettingsFromDiskMigrated();
    const existing = settings?.relayEncryptionKey;
    if (isJwkPair(existing)) {
      return existing;
    }
    // Same regeneration gate as the signing key: never mint a replacement
    // identity key off a swallowed read failure — a new encryption key breaks
    // the E2EE trust anchor pinned by every paired device. Verify "missing" via
    // the strict reader (throws on corrupt/unreadable) before generating.
    let verifiedSettings = settings;
    if (readSettingsStrict) {
      verifiedSettings = await readSettingsStrict();
      const verified = verifiedSettings?.relayEncryptionKey;
      if (isJwkPair(verified)) {
        return verified;
      }
    }
    // Loud on purpose: a new encryption key invalidates the E2EE trust anchor of
    // every paired device. Expected exactly once, on first relay use.
    console.warn('[relay-identity] Generating NEW relay encryption keypair (E2EE trust anchor changes; previously paired devices must re-pair)');
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const privateJwk = privateKey.export({ format: 'jwk' });
    const publicJwk = publicKey.export({ format: 'jwk' });
    await writeSettingsToDisk({ ...settings, ...(verifiedSettings || {}), relayEncryptionKey: { privateJwk, publicJwk } });
    return { privateJwk, publicJwk };
  };

  /** @returns {Promise<{ serverId: string, hostEncPubJwk: JsonWebKey }>} */
  const getRelayIdentity = async () => {
    cachedIdentity ??= {
      serverId: deriveServerId(deps, await getOrCreateSigningPublicJwk(deps)),
      hostEncPubJwk: (await getOrCreateEncryptionKeypair()).publicJwk,
    };
    return cachedIdentity;
  };

  return { getRelayIdentity };
};
