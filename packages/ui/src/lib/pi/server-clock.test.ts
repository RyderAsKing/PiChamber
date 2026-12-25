import { expect, test } from 'bun:test';

import { toClientTimestamp } from './server-clock';

test.each([
  ['moves a server time onto this device\'s clock', 90_000, 100_000, 95_000],
  ['keeps a time from a server that sends no clock', 90_000, undefined, 90_000],
  ['refuses a time that is not one', Number.NaN, 100_000, undefined],
])('%s', (_name, timestamp, serverNow, expected) => {
  expect(toClientTimestamp(timestamp, serverNow, 105_000)).toBe(expected as number);
});
