import crypto from 'node:crypto';
import fs from 'node:fs';

import { writeFileAtomicSync } from '../fs/atomic-write.js';
import { resolvePiChamberDataPath } from '../pichamber-data-dir.js';
import { httpOrigin, requestOrigin } from '../security/request-address.js';
import { loadWebAuthnLibrary } from './webauthn-library.js';

const STORE_VERSION = 1;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

const randomId = (bytes) => crypto.randomBytes(bytes).toString('base64url');

const passkeyError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

const labelOf = (value, fallback) => (
  (typeof value === 'string' && value.trim().replace(/\s+/g, ' ').slice(0, 120)) || fallback
);

/** The host a passkey belongs to: the one the browser shows, without its port. */
const rpIdOf = (req) => {
  const origin = requestOrigin(req);
  return origin ? new URL(origin).hostname.replace(/^\[|\]$/g, '') : '';
};

const parsePasskey = (record) => {
  if (typeof record?.id !== 'string' || typeof record.publicKey !== 'string' || typeof record.rpID !== 'string') return null;
  return {
    id: record.id,
    publicKey: record.publicKey,
    counter: Number.isFinite(record.counter) ? record.counter : 0,
    transports: Array.isArray(record.transports) ? record.transports : [],
    deviceType: record.deviceType ?? 'singleDevice',
    backedUp: record.backedUp === true,
    createdAt: record.createdAt ?? Date.now(),
    lastUsedAt: record.lastUsedAt ?? null,
    label: labelOf(record.label, 'Unnamed device'),
    rpID: record.rpID,
  };
};

/** Challenges handed to browsers; each is good for one answer. */
const createChallenges = () => {
  const open = new Map();
  return {
    add(challenge) {
      for (const [id, { expiresAt }] of open) {
        if (Date.now() >= expiresAt) open.delete(id);
      }
      const requestId = randomId(16);
      open.set(requestId, { ...challenge, expiresAt: Date.now() + CHALLENGE_TTL_MS });
      return requestId;
    },
    take(requestId, expiredMessage) {
      const challenge = open.get(requestId);
      open.delete(requestId);
      if (!challenge || Date.now() >= challenge.expiresAt) throw passkeyError(400, expiredMessage);
      return challenge;
    },
    clear: () => open.clear(),
  };
};

/**
 * Passkeys for the browser UI, kept in `ui-passkeys.json`. They belong to the
 * UI password: `passwordBinding` changes with it, and the passkeys made under
 * another binding are dropped. A passkey is usable only at the host it was made
 * at. Errors carry the `statusCode` to answer with.
 */
export const createUiPasskeys = ({
  passwordBinding,
  getPublicUrl = () => null,
  storeFile = resolvePiChamberDataPath('ui-passkeys.json'),
  loadLibrary = loadWebAuthnLibrary,
}) => {
  const registrations = createChallenges();
  const authentications = createChallenges();

  // Replaced in one step, so another server never reads half a store.
  const save = (store) => writeFileAtomicSync(storeFile, JSON.stringify(store, null, 2));

  const startOver = (userID = randomId(32)) => {
    const store = { version: STORE_VERSION, userID, passwordBinding, passkeys: [] };
    save(store);
    return store;
  };

  const load = () => {
    let stored;
    try {
      stored = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return startOver();
      // Read as empty, the next save would forget every passkey.
      console.warn('[UI Passkeys] Failed to read passkey store:', error?.code ?? 'not valid JSON');
      throw passkeyError(500, 'The saved passkeys cannot be read. Sign in with the password instead.');
    }
    const userID = typeof stored?.userID === 'string' && stored.userID ? stored.userID : undefined;
    if (stored?.passwordBinding !== passwordBinding) return startOver(userID);
    return {
      version: STORE_VERSION,
      userID: userID ?? randomId(32),
      passwordBinding,
      passkeys: Array.isArray(stored.passkeys) ? stored.passkeys.map(parsePasskey).filter(Boolean) : [],
    };
  };

  const passkeysAt = (rpID, { passkeys } = load()) => passkeys.filter((passkey) => passkey.rpID === rpID);

  const credentialIds = (passkeys) => passkeys.map(({ id, transports }) => ({ id, transports }));

  /** What an answer to a challenge from this request must match. */
  const expectationsOf = (req) => ({
    origins: [...new Set([requestOrigin(req), httpOrigin(getPublicUrl())].filter(Boolean))],
    rpID: rpIdOf(req),
  });

  const verificationOf = ({ challenge, origins, rpID }, response) => ({
    response,
    expectedChallenge: challenge,
    expectedOrigin: origins,
    expectedRPID: [rpID],
    requireUserVerification: true,
  });

  return {
    getStatus(req) {
      const rpID = rpIdOf(req);
      const passkeyCount = passkeysAt(rpID).length;
      return { enabled: true, hasPasskeys: passkeyCount > 0, passkeyCount, rpID };
    },

    listPasskeys: (req) => passkeysAt(rpIdOf(req)).map(({ id, label, createdAt, lastUsedAt, deviceType, backedUp }) => (
      { id, label, createdAt, lastUsedAt, deviceType, backedUp }
    )),

    revokePasskey(req, id) {
      const store = load();
      const rpID = rpIdOf(req);
      const passkeys = store.passkeys.filter((passkey) => passkey.id !== id || passkey.rpID !== rpID);
      if (passkeys.length === store.passkeys.length) throw passkeyError(404, 'Passkey not found for this host');
      save({ ...store, passkeys });
      return { revoked: true, passkeyCount: passkeysAt(rpID, { passkeys }).length };
    },

    /** Forgets every passkey, a store that cannot be read included. */
    clearAllPasskeys() {
      let clearedCount = 0;
      try {
        clearedCount = load().passkeys.length;
      } catch {
        // Unknown how many there were.
      }
      startOver();
      return { clearedCount };
    },

    async beginRegistration(req, { label } = {}) {
      const expected = expectationsOf(req);
      if (!expected.rpID) throw passkeyError(400, 'Unable to resolve a valid passkey host for this request');
      const store = load();
      const { generateRegistrationOptions } = await loadLibrary();
      const optionsJSON = await generateRegistrationOptions({
        rpName: 'PiChamber',
        rpID: expected.rpID,
        userID: Uint8Array.from(Buffer.from(store.userID, 'base64url')),
        userName: 'pichamber-ui',
        userDisplayName: 'PiChamber UI',
        attestationType: 'none',
        excludeCredentials: credentialIds(passkeysAt(expected.rpID, store)),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      });
      const requestId = registrations.add({ ...expected, challenge: optionsJSON.challenge, label: labelOf(label, 'This device') });
      return { requestId, optionsJSON };
    },

    async finishRegistration({ requestId, response } = {}) {
      const { verifyRegistrationResponse } = await loadLibrary();
      const expected = registrations.take(requestId, 'Passkey setup has expired. Please try again.');
      const { verified, registrationInfo } = await verifyRegistrationResponse(verificationOf(expected, response));
      if (!verified) throw passkeyError(400, 'Passkey registration could not be verified');

      const { credential, credentialDeviceType, credentialBackedUp } = registrationInfo;
      const store = load();
      const passkeys = [...store.passkeys.filter((passkey) => passkey.id !== credential.id), {
        id: credential.id,
        publicKey: Buffer.from(credential.publicKey).toString('base64url'),
        counter: credential.counter,
        transports: credential.transports ?? [],
        deviceType: credentialDeviceType,
        backedUp: credentialBackedUp,
        createdAt: Date.now(),
        lastUsedAt: null,
        label: expected.label,
        rpID: expected.rpID,
      }];
      save({ ...store, passkeys });
      return { verified: true, passkeyCount: passkeysAt(expected.rpID, { passkeys }).length };
    },

    async beginAuthentication(req) {
      const expected = expectationsOf(req);
      const passkeys = passkeysAt(expected.rpID);
      if (passkeys.length === 0) throw passkeyError(404, 'No passkeys are registered for this host yet');
      const { generateAuthenticationOptions } = await loadLibrary();
      const optionsJSON = await generateAuthenticationOptions({
        rpID: expected.rpID,
        userVerification: 'required',
        allowCredentials: credentialIds(passkeys),
      });
      return { requestId: authentications.add({ ...expected, challenge: optionsJSON.challenge }), optionsJSON };
    },

    async finishAuthentication({ requestId, response } = {}) {
      const { verifyAuthenticationResponse } = await loadLibrary();
      const passkey = load().passkeys.find(({ id }) => id === response?.id);
      if (!passkey) throw passkeyError(404, 'That passkey is not registered for this PiChamber instance');
      const expected = authentications.take(requestId, 'Passkey sign-in has expired. Please try again.');
      const { verified, authenticationInfo } = await verifyAuthenticationResponse({
        ...verificationOf(expected, response),
        credential: {
          id: passkey.id,
          publicKey: Buffer.from(passkey.publicKey, 'base64url'),
          counter: passkey.counter,
          transports: passkey.transports,
        },
      });
      if (!verified) throw passkeyError(400, 'Passkey sign-in could not be verified');

      // Read again: verifying took time, and a passkey may have been added or
      // removed meanwhile.
      const store = load();
      const used = { counter: authenticationInfo.newCounter, lastUsedAt: Date.now() };
      save({ ...store, passkeys: store.passkeys.map((entry) => (entry.id === passkey.id ? { ...entry, ...used } : entry)) });
      return { verified: true };
    },

    /** Forgets the open challenges. */
    dispose() {
      registrations.clear();
      authentications.clear();
    },
  };
};
