#!/usr/bin/env node
// Points nix/sources.json at a published release's Linux .deb packages.
// The hashes come from the digests GitHub records for each release asset, so
// nothing is downloaded. Usage: node scripts/update-nix-sources.mjs <version>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ARTIFACTS = {
  'x86_64-linux': (version) => `PiChamber-${version}-linux-amd64.deb`,
  'aarch64-linux': (version) => `PiChamber-${version}-linux-arm64.deb`,
};

export const sriFromDigest = (digest) => {
  const match = /^sha256:([0-9a-f]{64})$/.exec(String(digest || ''));
  if (!match) throw new Error(`Expected a sha256 digest, got: ${digest || '(missing)'}`);
  return `sha256-${Buffer.from(match[1], 'hex').toString('base64')}`;
};

export const buildNixSources = ({ version, assets }) => {
  const sources = { version };
  for (const [system, artifactName] of Object.entries(ARTIFACTS)) {
    const name = artifactName(version);
    const asset = assets.find((candidate) => candidate.name === name);
    if (!asset) throw new Error(`Release v${version} has no ${name}`);
    sources[system] = { url: asset.browser_download_url, hash: sriFromDigest(asset.digest) };
  }
  return sources;
};

const main = async () => {
  const version = String(process.argv[2] || '').replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error('Usage: node scripts/update-nix-sources.mjs <stable version, e.g. 1.1.1>');
  }
  const repository = process.env.GITHUB_REPOSITORY || 'RyderAsKing/PiChamber';
  const headers = { Accept: 'application/vnd.github+json' };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(`https://api.github.com/repos/${repository}/releases/tags/v${version}`, { headers });
  if (!response.ok) throw new Error(`Could not read release v${version}: HTTP ${response.status}`);
  const release = await response.json();

  const sources = buildNixSources({ version, assets: release.assets || [] });
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  fs.writeFileSync(path.join(root, 'nix', 'sources.json'), `${JSON.stringify(sources, null, 2)}\n`);
  console.log(`nix/sources.json now points at v${version}`);
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
