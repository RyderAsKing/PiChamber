import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createUiPasskeys } from './ui-passkeys.js';

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ORIGIN = 'http://localhost:3000';

const makeRequest = () => ({
  headers: { host: 'localhost:3000' },
  socket: {},
});

// Just enough CBOR for an attestation object and a COSE key.
const cborHead = (major, length) => {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 256) return Buffer.from([(major << 5) | 24, length]);
  return Buffer.from([(major << 5) | 25, length >> 8, length & 0xff]);
};

const cbor = (value) => {
  if (typeof value === 'number') return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (typeof value === 'string') return Buffer.concat([cborHead(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value]);
  return Buffer.concat([cborHead(5, value.size), ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)])]);
};

const sha256 = (data) => crypto.createHash('sha256').update(data).digest();
const toBase64Url = (data) => Buffer.from(data).toString('base64url');

// A P-256 platform authenticator with user verification, as a browser would
// hand PiChamber its responses.
const createSoftwareAuthenticator = () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const credentialId = crypto.randomBytes(16);
  const rpIdHash = sha256('localhost');
  let signCount = 0;

  const clientData = (type, challenge) => Buffer.from(JSON.stringify({
    type,
    challenge,
    origin: ORIGIN,
    crossOrigin: false,
  }));

  const counterBytes = () => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(signCount);
    return bytes;
  };

  return {
    register(optionsJSON) {
      const coseKey = cbor(new Map([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x, 'base64url')],
        [-3, Buffer.from(jwk.y, 'base64url')],
      ]));
      const credentialIdLength = Buffer.alloc(2);
      credentialIdLength.writeUInt16BE(credentialId.length);
      const authData = Buffer.concat([
        rpIdHash,
        Buffer.from([0x45]),
        counterBytes(),
        Buffer.alloc(16),
        credentialIdLength,
        credentialId,
        coseKey,
      ]);
      const attestationObject = cbor(new Map([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ]));
      return {
        id: toBase64Url(credentialId),
        rawId: toBase64Url(credentialId),
        type: 'public-key',
        response: {
          clientDataJSON: toBase64Url(clientData('webauthn.create', optionsJSON.challenge)),
          attestationObject: toBase64Url(attestationObject),
          transports: ['internal'],
        },
        clientExtensionResults: {},
      };
    },

    authenticate(optionsJSON) {
      signCount += 1;
      const authenticatorData = Buffer.concat([rpIdHash, Buffer.from([0x05]), counterBytes()]);
      const clientDataJSON = clientData('webauthn.get', optionsJSON.challenge);
      // Node signs ECDSA as DER; verifying it unwraps the DER with
      // @peculiar/asn1-schema and @peculiar/asn1-ecc, the registry that breaks
      // when those packages load different copies of asn1-schema.
      const signature = crypto.sign('sha256', Buffer.concat([authenticatorData, sha256(clientDataJSON)]), privateKey);
      return {
        id: toBase64Url(credentialId),
        rawId: toBase64Url(credentialId),
        type: 'public-key',
        response: {
          clientDataJSON: toBase64Url(clientDataJSON),
          authenticatorData: toBase64Url(authenticatorData),
          signature: toBase64Url(signature),
        },
        clientExtensionResults: {},
      };
    },
  };
};

describe('passkey ceremonies', () => {
  let tempDir;
  let bundleUrl;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-webauthn-bundle-'));
    const outfile = path.join(tempDir, 'simplewebauthn-server.mjs');
    const result = spawnSync('bun', [path.join(webDir, 'scripts', 'bundle-webauthn.mjs'), '--outfile', outfile], {
      cwd: webDir,
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      throw new Error(`bundle-webauthn.mjs failed: ${result.error?.message || result.stderr || result.stdout}`);
    }
    bundleUrl = pathToFileURL(outfile).href;
  }, 60_000);

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // The loader uses the bundle only when its stamped version equals the
  // version package.json pins, so the pin has to be exact: with a range, a
  // published install would always fall back to the dependency.
  it('stamps the pinned library version and ships its licences', () => {
    const pinned = JSON.parse(fs.readFileSync(path.join(webDir, 'package.json'), 'utf8'))
      .dependencies['@simplewebauthn/server'];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);

    const firstLine = fs.readFileSync(fileURLToPath(bundleUrl), 'utf8').split('\n', 1)[0];
    expect(firstLine).toContain(`from @simplewebauthn/server@${pinned}. Do not edit.`);

    const licenses = fs.readFileSync(path.join(tempDir, 'simplewebauthn-server.LICENSES.txt'), 'utf8');
    expect(licenses).toContain(`@simplewebauthn/server@${pinned} (MIT)`);
    expect(licenses).toContain('@peculiar/asn1-schema@');
  });

  describe.each([
    ['the bundle', () => import(bundleUrl)],
    ['the dependency', () => import('@simplewebauthn/server')],
  ])('with %s', (_label, loadLibrary) => {
    it('registers a passkey and signs in with it', async () => {
      const storeFile = path.join(tempDir, `ui-passkeys-${crypto.randomUUID()}.json`);
      const passkeys = createUiPasskeys({ passwordBinding: 'binding', storeFile, loadLibrary });
      const authenticator = createSoftwareAuthenticator();

      const registration = await passkeys.beginRegistration(makeRequest(), { label: 'Laptop' });
      await expect(passkeys.finishRegistration({
        requestId: registration.requestId,
        response: authenticator.register(registration.optionsJSON),
      })).resolves.toEqual({ verified: true, passkeyCount: 1 });

      const authentication = await passkeys.beginAuthentication(makeRequest());
      await expect(passkeys.finishAuthentication({
        requestId: authentication.requestId,
        response: authenticator.authenticate(authentication.optionsJSON),
      })).resolves.toEqual({ verified: true });

      const [stored] = JSON.parse(fs.readFileSync(storeFile, 'utf8')).passkeys;
      expect(stored).toMatchObject({ label: 'Laptop', counter: 1, rpID: 'localhost' });
    });
  });
});
