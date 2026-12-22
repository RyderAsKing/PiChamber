import {
  MAX_LABEL_LENGTH, createRecordStore, hashSecret, matchesHash, now, randomHex, randomSecret, text, timestamp,
} from './record-store.js';

const TOKEN_PREFIX = 'oc_client_';
const LAST_USED_WRITE_INTERVAL_MS = 60_000;

/** What an issuer or a stored record says about a client; the rest is this module's. */
const describe = (client) => ({
  label: text(client.label)?.slice(0, MAX_LABEL_LENGTH) ?? 'Remote client',
  expiresAt: timestamp(client.expiresAt),
  clientKind: text(client.clientKind),
  dedupeKey: text(client.dedupeKey),
  authMethod: text(client.authMethod),
  pairingId: text(client.pairingId),
  deviceName: text(client.deviceName),
  devicePlatform: text(client.devicePlatform),
  deviceModel: text(client.deviceModel),
  appVersion: text(client.appVersion),
  usesRelay: client.usesRelay === true,
});

const publicClient = ({ tokenHash: _tokenHash, dedupeKey: _dedupeKey, ...client }) => client;

const isValid = (client) => Boolean(client) && !client.revokedAt
  && !(client.expiresAt && Date.parse(client.expiresAt) <= Date.now());

export const createRemoteClientAuthRuntime = ({ storePath }) => {
  const store = createRecordStore({
    file: storePath,
    key: 'clients',
    normalize: (client) => ({
      id: text(client.id),
      tokenHash: text(client.tokenHash) ?? '',
      createdAt: text(client.createdAt),
      lastUsedAt: text(client.lastUsedAt),
      revokedAt: text(client.revokedAt),
      lastTransport: ['relay', 'direct'].includes(client.lastTransport) ? client.lastTransport : null,
      ...describe(client),
    }),
  });

  const listClients = () => store.use((clients) => clients.map(publicClient));

  const createClient = (details = {}) => store.use(async (clients, save) => {
    const token = `${TOKEN_PREFIX}${randomSecret()}`;
    const client = {
      id: randomHex(12),
      tokenHash: hashSecret(token),
      createdAt: now(),
      lastUsedAt: null,
      revokedAt: null,
      lastTransport: null,
      ...describe(details),
    };
    // One client per dedupe key. A token with a kind and a key also replaces
    // the desktop's tokens from before either existed, which have only its
    // label: they no longer pass the client-create gate and would stay forever.
    const isReplaced = (entry) => entry.dedupeKey === client.dedupeKey
      || (client.clientKind && entry.label === client.label && !entry.clientKind && !entry.dedupeKey);
    await save([...(client.dedupeKey ? clients.filter((entry) => !isReplaced(entry)) : clients), client]);
    return { client: publicClient(client), token };
  });

  const revokeClient = (id) => store.use(async (clients, save) => {
    const client = clients.find((entry) => entry.id === id);
    if (!client) return { revoked: false };
    client.revokedAt ??= now();
    await save(clients);
    return { revoked: true, client: publicClient(client) };
  });

  const purgeRevokedClients = () => store.use(async (clients, save) => {
    const kept = clients.filter((entry) => !entry.revokedAt);
    if (kept.length < clients.length) await save(kept);
    return { purged: clients.length - kept.length };
  });

  // For credentials that name a client without its token. An encrypted URL
  // token embeds the principal, so one minted moments before a revocation is
  // refused here when it opens a connection, though it has not expired.
  const isClientValid = (id) => store.use((clients) => isValid(clients.find((entry) => entry.id === id)));

  // The file is shared with other processes, which cannot report a revocation
  // here, so the revocation coordinator polls this. A failed read rejects:
  // the caller tries again instead of taking it for an empty list.
  const listRevokedClientIds = () => store.use((clients) => clients.filter((entry) => entry.revokedAt).map((entry) => entry.id));

  const authenticateBearerToken = async (token, req) => {
    if (typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX)) return null;
    // The relay's tunnel proxy stamps every request it forwards; anything else
    // is direct (local, LAN or a tunnel URL).
    const transport = req?.headers?.['x-pichamber-relay-connection'] ? 'relay' : 'direct';
    return store.use(async (clients, save) => {
      const client = clients.find((entry) => !entry.revokedAt && matchesHash(entry.tokenHash, token));
      if (!isValid(client)) return null;
      const lastUsedAt = Date.parse(client.lastUsedAt ?? '');
      const isDue = !Number.isFinite(lastUsedAt) || Date.now() - lastUsedAt >= LAST_USED_WRITE_INTERVAL_MS;
      // A changed transport is written at once, so the device list shows it
      // without the wait. A device once seen on the relay keeps `usesRelay`,
      // whatever its pairing recorded.
      if (isDue || client.lastTransport !== transport) {
        client.usesRelay ||= transport === 'relay';
        client.lastUsedAt = now();
        client.lastTransport = transport;
        await save(clients);
      }
      return { ok: true, clientId: client.id, sessionToken: client.id, client: publicClient(client) };
    });
  };

  return {
    authenticateBearerToken,
    createClient,
    listClients,
    purgeRevokedClients,
    revokeClient,
    isClientValid,
    listRevokedClientIds,
  };
};
