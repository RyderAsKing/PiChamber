import {
  MAX_LABEL_LENGTH, createRecordStore, hashSecret, matchesHash, now, randomHex, randomSecret, text, timestamp,
} from './record-store.js';

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const CLIENT_KINDS = ['mobile', 'desktop'];

// Shown in the pending-devices list when the operator typed no name. Only
// shown: the stored label stays null, so redeeming can fall back to the name
// the device reports.
const PAIRING_LABEL_PLACEHOLDER = 'Pair new device';

const clientKind = (value) => CLIENT_KINDS.find((kind) => kind === text(value)) ?? null;

const allowedKinds = (value) => {
  const kinds = Array.isArray(value) ? [...new Set(value.map(clientKind).filter(Boolean))] : [];
  return kinds.length > 0 ? kinds : CLIENT_KINDS;
};

const publicSession = ({ secretHash: _secretHash, ...session }) => ({
  ...session,
  label: session.label || PAIRING_LABEL_PLACEHOLDER,
});

const isPending = (session) => !session.usedAt && !session.cancelledAt && Date.parse(session.expiresAt) > Date.now();

/** Every refused redemption reads the same, so a guess learns nothing. */
export class PairingRedeemError extends Error {
  statusCode = 400;

  constructor() {
    super('Invalid or expired pairing session');
  }
}

export const createClientPairingRuntime = ({ storePath, remoteClientAuthRuntime, ttlMs = DEFAULT_TTL_MS }) => {
  const store = createRecordStore({
    file: storePath,
    key: 'sessions',
    normalize: (session) => ({
      id: text(session.id),
      secretHash: text(session.secretHash) ?? '',
      createdAt: timestamp(session.createdAt),
      // A session without a readable end has ended.
      expiresAt: timestamp(session.expiresAt) ?? new Date(0).toISOString(),
      usedAt: timestamp(session.usedAt),
      cancelledAt: timestamp(session.cancelledAt),
      clientId: text(session.clientId),
      label: text(session.label),
      fingerprint: text(session.fingerprint),
      allowedClientKinds: allowedKinds(session.allowedClientKinds),
      createdByClientId: text(session.createdByClientId),
      usesRelay: session.usesRelay === true,
    }),
  });

  // Used and cancelled sessions stay for one more lifetime; expired ones go.
  const isWorthKeeping = (session) => {
    const endedAt = session.usedAt ?? session.cancelledAt;
    return endedAt ? Date.parse(endedAt) >= Date.now() - ttlMs : isPending(session);
  };

  const createPairingSession = ({ label, allowedClientKinds, createdByClientId, usesRelay } = {}) => store.use(async (sessions, save) => {
    const secret = randomSecret();
    const session = {
      id: `pair_${randomHex(12)}`,
      secretHash: hashSecret(secret),
      createdAt: now(),
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
      usedAt: null,
      cancelledAt: null,
      clientId: null,
      label: text(label)?.slice(0, MAX_LABEL_LENGTH) ?? null,
      fingerprint: `${randomHex(2)}-${randomHex(2)}`.toUpperCase(),
      allowedClientKinds: allowedKinds(allowedClientKinds),
      createdByClientId: text(createdByClientId),
      usesRelay: usesRelay === true,
    };
    await save([...sessions.filter(isWorthKeeping), session]);
    return { pairing: { ...publicSession(session), secret } };
  });

  /** Sessions a device can still redeem: link created, device not yet connected. */
  const listPendingSessions = () => store.use((sessions) => sessions.filter(isPending).map(publicSession));

  const cancelPairingSession = (id) => store.use(async (sessions, save) => {
    const session = sessions.find((entry) => entry.id === id);
    if (!session) return { cancelled: false };
    session.cancelledAt ??= now();
    await save(sessions);
    return { cancelled: true, pairing: publicSession(session) };
  });

  const redeemPairingSession = ({ pairingId, secret, clientKind: requestedKind, clientLabel, dedupeKey, ...device } = {}) => store.use(async (sessions, save) => {
    const givenSecret = text(secret);
    const kind = clientKind(requestedKind) ?? 'mobile';
    const session = sessions.find((entry) => entry.id === text(pairingId));
    if (!session || !givenSecret || !isPending(session)
      || !session.allowedClientKinds.includes(kind) || !matchesHash(session.secretHash, givenSecret)) {
      throw new PairingRedeemError();
    }

    const { client, token } = await remoteClientAuthRuntime.createClient({
      // The name the operator typed is THIS server's name for the device, so it
      // wins over the one the device reports.
      label: session.label ?? text(clientLabel) ?? device.deviceName,
      clientKind: kind,
      dedupeKey: text(dedupeKey) ?? `pairing:${session.id}`,
      authMethod: 'pairing',
      pairingId: session.id,
      deviceName: device.deviceName,
      devicePlatform: device.devicePlatform,
      deviceModel: device.deviceModel,
      appVersion: device.appVersion,
      usesRelay: session.usesRelay,
    });
    session.usedAt = now();
    session.clientId = client.id;
    await save(sessions);
    return { pairing: publicSession(session), client, token };
  });

  return { createPairingSession, listPendingSessions, cancelPairingSession, redeemPairingSession };
};
