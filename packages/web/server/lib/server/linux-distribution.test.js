import { expect, test } from 'vitest';

import { detectLinuxDistribution } from './linux-distribution.js';

test.each([
  ['ID=ubuntu\n', 'ubuntu'],
  ['ID="archlinux"\n', 'arch'],
  ['ID=custom\nID_LIKE="debian ubuntu"\n', 'debian'],
  ['ID=gentoo\n', null],
  [null, null],
])('os-release %j is %s', (text, expected) => {
  const readFile = () => {
    if (text === null) throw new Error('missing');
    return text;
  };
  expect(detectLinuxDistribution({ platform: 'linux', readFile })).toBe(expected);
  expect(detectLinuxDistribution({ platform: 'win32', readFile })).toBeNull();
});
