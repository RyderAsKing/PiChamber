import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { createPiUiSettingsStore } from '../pi/ui-settings-store.js';
import { createServerIdResolver, deriveServerId } from './server-id.js';

let dataDir;
const file = (name) => join(dataDir, name);
const read = (name) => JSON.parse(readFileSync(file(name), 'utf8'));
/** Each call is a new process. */
const start = () => createServerIdResolver({ dataDir });
const saveUiSetting = () => createPiUiSettingsStore({ file: file('settings.json') }).write({ fontSize: 15 });

const keyPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { privateJwk: privateKey.export({ format: 'jwk' }), publicJwk: publicKey.export({ format: 'jwk' }) };
};

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'pichamber-server-id-'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dataDir, { recursive: true, force: true });
});

test('keeps this id for this key, in every version', () => {
  const key = { kty: 'EC', x: 'eA', y: 'eQ', crv: 'P-256' };
  expect(deriveServerId(key)).toBe('XsuzE82157538AHHoFSQ-ycaXD33mFy1mVFXbB4k0V4');
});

test('a first start makes one id, in a file only its owner reads, and keeps it', async () => {
  const server = start();
  const [id, again] = await Promise.all([server.getServerId(), server.getServerId()]);
  expect(again).toBe(id);
  expect(deriveServerId(read('relay-identity.json').relaySigningKey.publicJwk)).toBe(id);
  expect(readdirSync(dataDir)).toEqual(['relay-identity.json']);
  expect(statSync(file('relay-identity.json')).mode & 0o777).toBe(0o600);

  await saveUiSetting();
  expect(await start().getServerId()).toBe(id);
});

test('an install with its key in settings.json keeps its id when the UI rewrites that file', async () => {
  const relaySigningKey = keyPair();
  writeFileSync(file('settings.json'), JSON.stringify({ relaySigningKey }));
  const id = deriveServerId(relaySigningKey.publicJwk);

  expect(await start().getServerId()).toBe(id);
  expect(read('settings.json')).toEqual({ relaySigningKey });
  await saveUiSetting();
  expect(read('settings.json').relaySigningKey).toBeUndefined();
  expect(await start().getServerId()).toBe(id);
});

test.each(['relay-identity.json', 'settings.json'])('a damaged %s gives no id, and is left as it is', async (name) => {
  writeFileSync(file(name), '{ not json');
  const server = start();
  await expect(server.getServerId()).rejects.toThrow();
  await expect(server.getServerId()).rejects.toThrow();
  expect(readdirSync(dataDir)).toEqual([name]);
  expect(readFileSync(file(name), 'utf8')).toBe('{ not json');
});
