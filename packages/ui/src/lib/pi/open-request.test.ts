import { expect, test } from 'bun:test';

import { decideOpenRequest, describeOpenRequestPrompt, describeOpenRequestUrl, extractOpenableUrls } from './open-request';

const MINUTE = 60_000;

// Ages are measured on the server's clock, which may also run backwards.
test.each([
  ['http://localhost:4000/review', 0, true, 'panel'],
  ['https://github.com/login/device', 10, true, 'external'],
  ['http://localhost:4000/review', -5, true, 'panel'],
  ['http://localhost:4000/review', 10.1, false, 'panel'],
] as const)('%s after %d minutes: asks %p, opens in the %s', (url, age, showNotice, target) => {
  expect(decideOpenRequest({ url, createdAt: 100 * MINUTE, serverNow: (100 + age) * MINUTE })).toEqual({ showNotice, target });
});

// A phone has no PiChamber browser, so it can only say that a page is ready.
test.each([
  ['panel', false, true, 'Opens in the PiChamber browser.'],
  ['panel', true, false, 'Open PiChamber on a larger screen to view it.'],
  ['external', true, true, 'Opens in your browser.'],
] as const)('a %s page (phone: %p) can be opened: %p', (target, isMobile, canOpen, says) => {
  expect(describeOpenRequestPrompt('a.test/x', target, { isMobile })).toMatchObject({ canOpen, description: `a.test/x. ${says}` });
});

test.each([
  ['http://localhost:4000/?token=1', 'localhost:4000'],
  [`https://a.test/${'x'.repeat(100)}`, `a.test/${'x'.repeat(72)}…`],
  ['not a url', 'not a url'],
])('%s is named %s', (url, label) => {
  expect(describeOpenRequestUrl(url)).toBe(label);
});

test.each([
  ['Review at http://localhost:4000/r. Also (https://x.test/a), http://localhost:4000/r', ['http://localhost:4000/r', 'https://x.test/a']],
  ['\u001b[36mhttp://localhost:1/a\u001b[0m', ['http://localhost:1/a']],
  ['http://a.test http://b.test http://c.test http://d.test', ['http://a.test', 'http://b.test', 'http://c.test']],
  ['http:// and ftp://a.test', []],
  ['', []],
])('the links in %j', (text, urls) => {
  expect(extractOpenableUrls(text)).toEqual(urls);
});
