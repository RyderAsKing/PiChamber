import { expect, test } from 'bun:test';
import { describeServerPlatform } from './serverPlatform';

test.each([
  ['an unknown server', null, 'Server', 'server'],
  ['Docker, whatever it runs on', { deploymentKind: 'docker', serverPlatform: 'linux', serverDistribution: 'debian' }, 'Docker', 'docker'],
  ['Windows', { serverPlatform: 'win32' }, 'Windows', 'windows'],
  ['macOS', { serverPlatform: 'darwin' }, 'macOS', 'apple'],
  ['a known Linux distribution', { serverPlatform: 'linux', serverDistribution: 'nixos' }, 'NixOS', 'nixos'],
  ['any other Linux distribution', { serverPlatform: 'linux', serverDistribution: 'gentoo' }, 'Linux', 'terminal-box'],
])('describes %s', (_case, metadata, name, icon) => {
  expect(describeServerPlatform(metadata)).toMatchObject({ name, icon });
});
