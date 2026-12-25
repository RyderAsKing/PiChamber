import { expect, test } from 'vitest';

import { resolveServerProfile } from './server-profile.js';

test.each([
  ['installed web server', { port: 3000 }, 'web-p3000', false],
  ['web server on another port', { port: 3902 }, 'web-p3902', false],
  ['web server on a port the system picks', { port: 0 }, 'web-pauto', false],
  ['development web server', { env: { PICHAMBER_SERVER_PROFILE_KIND: 'dev' }, port: 3000 }, 'web-dev-p3000', true],
  ['desktop app', { env: { PICHAMBER_RUNTIME: 'desktop' }, port: 4000 }, 'desktop', false],
  ['desktop app in development', { env: { PICHAMBER_RUNTIME: 'desktop', PICHAMBER_ELECTRON_DEV: '1' } }, 'desktop-dev', true],
  // A name someone typed is hashed, never used as a path.
  ['named profile', { env: { PICHAMBER_SERVER_PROFILE: '../../evil' }, port: 3000 }, expect.stringMatching(/^custom-[0-9a-f]{16}$/), false],
  ['named development profile', { env: { PICHAMBER_SERVER_PROFILE: 'mine', PICHAMBER_SERVER_PROFILE_KIND: 'dev' } }, expect.stringMatching(/^custom-/), true],
])('%s keeps one profile across launches', (_name, options, profileKey, development) => {
  const [first, second] = [0, 1].map(() => resolveServerProfile({ env: {}, ...options }));
  expect(first).toMatchObject({ profileKey, development });
  expect(second.profileKey).toBe(first.profileKey);
  expect(second.serverInstanceId).not.toBe(first.serverInstanceId);
});

test('refuses a profile name that is too long', () => {
  expect(() => resolveServerProfile({ env: { PICHAMBER_SERVER_PROFILE: 'a'.repeat(129) } })).toThrow('too long');
});
