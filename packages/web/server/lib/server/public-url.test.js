import { expect, test } from 'vitest';

import { parsePublicUrl, PublicUrlError } from './public-url.js';

test.each([
  [undefined, null],
  [null, null],
  ['   ', null],
  [' https://pichamber.example.com/ ', 'https://pichamber.example.com'],
  ['http://box.lan:8080', 'http://box.lan:8080'],
  ['https://pichamber.example.com:443', 'https://pichamber.example.com'],
])('%j is %s', (value, expected) => {
  expect(parsePublicUrl(value)).toBe(expected);
});

test.each([
  ['not a url', 'is not a valid URL'],
  ['ftp://pichamber.example.com', 'must start with http:// or https://'],
  // The message must not repeat the value, which could carry a password.
  ['https://user:secret@pichamber.example.com', /^--public-url must not contain a user name or password\.$/],
  ['https://example.com/pichamber', 'without a path, query, or fragment'],
  ['https://example.com/?a=1', 'without a path, query, or fragment'],
  ['https://example.com/#a', 'without a path, query, or fragment'],
])('refuses %s', (value, message) => {
  const parse = () => parsePublicUrl(value, { source: '--public-url' });
  expect(parse).toThrow(PublicUrlError);
  expect(parse).toThrow(message);
});
