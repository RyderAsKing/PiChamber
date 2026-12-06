import assert from 'node:assert/strict';
import test from 'node:test';

import { buildNixSources, sriFromDigest } from './update-nix-sources.mjs';

const HEX = 'fbe62accf67f824d3c35e61ecd4ffc8a758397c08cd0d009d37b87787797ad01';

test('converts a GitHub asset digest into a Nix SRI hash', () => {
  assert.equal(sriFromDigest(`sha256:${HEX}`), `sha256-${Buffer.from(HEX, 'hex').toString('base64')}`);
  assert.throws(() => sriFromDigest(undefined), /Expected a sha256 digest/);
  assert.throws(() => sriFromDigest('sha512:abc'), /Expected a sha256 digest/);
});

test('picks both Linux .deb packages and refuses a release missing one', () => {
  const asset = (name) => ({ name, digest: `sha256:${HEX}`, browser_download_url: `https://example.test/${name}` });
  const sources = buildNixSources({
    version: '1.1.1',
    assets: [asset('PiChamber-1.1.1-linux-amd64.deb'), asset('PiChamber-1.1.1-linux-arm64.deb'), asset('PiChamber-1.1.1-x86_64.AppImage')],
  });
  assert.equal(sources.version, '1.1.1');
  assert.equal(sources['x86_64-linux'].url, 'https://example.test/PiChamber-1.1.1-linux-amd64.deb');
  assert.equal(sources['aarch64-linux'].url, 'https://example.test/PiChamber-1.1.1-linux-arm64.deb');
  assert.throws(
    () => buildNixSources({ version: '1.1.1', assets: [asset('PiChamber-1.1.1-linux-amd64.deb')] }),
    /no PiChamber-1\.1\.1-linux-arm64\.deb/,
  );
});
