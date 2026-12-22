import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createUiPasskeys } from './ui-passkeys.js';

const makeRequest = () => ({
  headers: { host: 'localhost:3000' },
  socket: {},
});

describe('createUiPasskeys when the WebAuthn library cannot load', () => {
  let tempDir;
  let storeFile;

  const unavailable = () => Object.assign(
    new Error('Passkeys are unavailable on this server. Sign in with the password instead.'),
    { statusCode: 503 },
  );

  const createPasskeys = (loadLibrary) => createUiPasskeys({ passwordBinding: 'binding', storeFile, loadLibrary });

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-passkeys-'));
    storeFile = path.join(tempDir, 'ui-passkeys.json');
    fs.writeFileSync(storeFile, JSON.stringify({
      version: 1,
      userID: Buffer.from('user').toString('base64url'),
      passwordBinding: 'binding',
      passkeys: [{ id: 'credential', publicKey: 'key', rpID: 'localhost' }],
    }));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('serves status, list, and revoke without loading the library', () => {
    const loadLibrary = vi.fn();
    const passkeys = createPasskeys(loadLibrary);

    expect(passkeys.getStatus(makeRequest())).toMatchObject({ enabled: true, passkeyCount: 1 });
    expect(passkeys.listPasskeys(makeRequest())).toHaveLength(1);
    expect(passkeys.revokePasskey(makeRequest(), 'credential')).toEqual({ revoked: true, passkeyCount: 0 });
    expect(loadLibrary).not.toHaveBeenCalled();
  });

  it('passes the 503 through every ceremony', async () => {
    const passkeys = createPasskeys(async () => {
      throw unavailable();
    });

    const errors = await Promise.all([
      passkeys.beginRegistration(makeRequest()),
      passkeys.finishRegistration({ requestId: 'stale', response: {} }),
      passkeys.beginAuthentication(makeRequest()),
      passkeys.finishAuthentication({ requestId: 'stale', response: { id: 'credential' } }),
    ].map((ceremony) => ceremony.catch((error) => error)));

    for (const error of errors) {
      expect(error.statusCode).toBe(503);
    }
  });

  it('reports a damaged store instead of forgetting every passkey, until a global sign-out', () => {
    const passkeys = createPasskeys(vi.fn());
    fs.writeFileSync(storeFile, '{"version":1,"passk');

    expect(() => passkeys.listPasskeys(makeRequest())).toThrow('cannot be read');
    expect(fs.readFileSync(storeFile, 'utf8')).toBe('{"version":1,"passk');
    expect(passkeys.clearAllPasskeys()).toEqual({ clearedCount: 0 });
    expect(passkeys.listPasskeys(makeRequest())).toEqual([]);
  });
});
