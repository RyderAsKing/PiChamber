import assert from 'node:assert/strict';
import test from 'node:test';

import { parseDeepLink, parsePairingLink } from './deep-link-url.mjs';
import { createReadyQueue } from './ready-queue.mjs';

const pairing = (payload, version = '2') => {
  const encoded = Buffer.from(JSON.stringify({ v: 2, pairingId: 'pair', secret: 'secret', ...payload })).toString('base64url');
  return parsePairingLink(parseDeepLink(`pichamber://connect?v=${version}&p=${encoded}`).url);
};
const candidates = [
  { type: 'tunnel', url: 'https://later.example' },
  { type: 'lan', url: 'http://10.0.0.2:3000', priority: 1 },
  { type: 'relay', url: 'wss://relay.example' },
  { type: 'other', url: 'https://unknown.example', priority: 0 },
];

test('reads deep links', () => {
  const { type, value } = parseDeepLink('pichamber://session/abc%20def');
  assert.deepEqual({ type, value }, { type: 'session', value: 'abc def' });
  for (const raw of ['https://example.com', 'pichamber://', 'not a url']) assert.equal(parseDeepLink(raw), null);
});

test('reads pairing links, best address first', () => {
  const result = pairing({ candidates, fingerprint: 'AB-CD' });
  assert.equal(result.label, 'PiChamber');
  assert.equal(result.fingerprint, 'AB-CD');
  assert.deepEqual(result.candidates.map(({ url }) => url), ['http://10.0.0.2:3000/', 'https://later.example/']);
});

test('refuses incomplete, expired and unknown pairing links', () => {
  assert.equal(pairing({ candidates }, '1'), null);
  assert.equal(pairing({ candidates, secret: '' }), null);
  assert.equal(pairing({ candidates: [] }), null);
  assert.equal(pairing({ candidates, expiresAt: '2020-01-01T00:00:00Z' }), null);
  assert.equal(parsePairingLink(parseDeepLink('pichamber://connect?v=2&p=broken').url), null);
});

test('holds work until ready, then runs it in order', () => {
  let ready = false;
  const seen = [];
  const queue = createReadyQueue(() => ready);
  queue.run(() => seen.push(1));
  queue.run(() => seen.push(2));
  queue.flush();
  assert.deepEqual(seen, []);
  ready = true;
  queue.flush();
  queue.run(() => seen.push(3));
  assert.deepEqual(seen, [1, 2, 3]);
});
