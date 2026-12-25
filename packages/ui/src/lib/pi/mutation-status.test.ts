import { expect, test } from 'bun:test';

import { isDeferredPiMutation, isSessionBusyError } from './mutation-status';

test('a busy session is known by its code, or by the text older servers send', () => {
  expect([
    { code: 'SESSION_BUSY' }, new Error('Pi request failed: SESSION_BUSY'), { code: 'DAEMON_REQUEST_FAILED' }, null,
  ].map(isSessionBusyError)).toEqual([true, true, false, false]);
  expect([{ deferred: true }, { deferred: false }, null].map(isDeferredPiMutation)).toEqual([true, false, false]);
});
