// Per-server relay signing identity (ECDSA P-256). The keypair defines the
// host's serverId (base64url(SHA-256(canonical public JWK))): the private
// relay's routing id and the identity paired clients pin via /health.
// Storage is via the injected accessors backed by the host-local
// `<dataDir>/relay-identity.json` (see `identity-store.js`) — never
// settings.json, which is portable between hosts and rewritten by the UI
// settings store. Existing installs migrate: when the
// identity file does not exist, reads fall back to the legacy settings.json
// keys so serverId stays stable (paired devices pin it).

/**
 * @param {{
 *   crypto: typeof import('node:crypto'),
 *   readSettingsFromDiskMigrated: () => Promise<object>,
 *   writeSettingsToDisk: (settings: object) => Promise<void>,
 *   readSettingsStrict?: () => Promise<object>,
 * }} deps
 * @returns {Promise<JsonWebKey>} the public half; the id only needs that
 */
export const getOrCreateSigningPublicJwk = async ({ crypto, readSettingsFromDiskMigrated, writeSettingsToDisk, readSettingsStrict }) => {
  const settings = await readSettingsFromDiskMigrated();
  const existing = settings?.relaySigningKey;
  if (existing && existing.privateJwk && existing.publicJwk) {
    return existing.publicJwk;
  }
  // Regeneration gate: the lenient settings reader maps read failures to `{}`,
  // indistinguishable from "first run". Minting a new keypair changes serverId,
  // which orphans every paired device AND the write below would
  // clobber the identity file with the empty spread. Re-verify with the strict
  // reader (throws on corrupt/unreadable) before generating; if it finds the
  // key the lenient read lost, use it and generate nothing.
  let verifiedSettings = settings;
  if (readSettingsStrict) {
    verifiedSettings = await readSettingsStrict();
    const verified = verifiedSettings?.relaySigningKey;
    if (verified && verified.privateJwk && verified.publicJwk) {
      return verified.publicJwk;
    }
  }
  // Loud on purpose: a new signing key means a new serverId — every previously
  // paired device is orphaned. Expected exactly once, on first run.
  console.warn('[relay-identity] Generating NEW relay signing keypair (serverId changes; previously paired devices must re-pair)');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const privateJwk = privateKey.export({ format: 'jwk' });
  const publicJwk = publicKey.export({ format: 'jwk' });
  await writeSettingsToDisk({ ...settings, ...(verifiedSettings || {}), relaySigningKey: { privateJwk, publicJwk } });
  return publicJwk;
};

// Fixed key order so the hash is stable regardless of stored JSON field order.
// Byte-for-byte mirror of canonicalJwk in pichamber-website apps/api relay-auth.ts.
/** @param {JsonWebKey} jwk */
export const canonicalPublicJwkString = (jwk) =>
  JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });

/**
 * serverId = base64url(SHA-256(canonical public JWK)). This id is the
 * private relay's routing key, so the derivation must stay stable.
 * @param {{ crypto: typeof import('node:crypto') }} deps
 * @param {JsonWebKey} publicJwk
 */
export const deriveServerId = ({ crypto }, publicJwk) =>
  crypto.createHash('sha256').update(canonicalPublicJwkString(publicJwk)).digest('base64url');
