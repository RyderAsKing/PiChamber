import { describe, expect, it } from 'vitest';

import { createFramePolicyChecker, createPublicLookup } from './frame-policy.js';

const ORIGIN = 'http://192.168.0.5:5180';

/** A checker over `sites` (address -> response headers), and the addresses it asked. */
const checkerFor = (sites, options) => {
  const asked = [];
  const checker = createFramePolicyChecker({
    fetchHeaders: async ({ href }) => {
      asked.push(href);
      if (!sites[href]) throw new Error('ECONNREFUSED');
      return { status: sites[href].location ? 302 : 200, headers: sites[href] };
    },
    ...options,
  });
  return { check: (url, origin = ORIGIN) => checker.check(url, origin), asked };
};

describe('whether a site refuses to be shown in a frame', () => {
  it.each([
    [{}, 'allowed'],
    [{ 'x-frame-options': 'SAMEORIGIN' }, 'refused', 'x-frame-options'],
    [{ 'x-frame-options': 'deny' }, 'refused', 'x-frame-options'],
    [{ 'x-frame-options': 'deny, sameorigin' }, 'refused', 'x-frame-options'],
    [{ 'x-frame-options': 'ALLOW-FROM https://a.example' }, 'allowed'],
    // frame-ancestors wins over X-Frame-Options.
    [{ 'x-frame-options': 'DENY', 'content-security-policy': 'frame-ancestors *' }, 'allowed'],
    [{ 'content-security-policy': "default-src 'self'; frame-ancestors 'none'" }, 'refused', 'frame-ancestors'],
    [{ 'content-security-policy': "frame-ancestors 'self' https://*.example.com" }, 'refused', 'frame-ancestors'],
    // Every policy that has one must allow it.
    [{ 'content-security-policy': "frame-ancestors *, script-src 'self', frame-ancestors 'none'" }, 'refused', 'frame-ancestors'],
    [{ 'content-security-policy': 'frame-ancestors http://192.168.0.5:5180' }, 'allowed'],
    [{ 'content-security-policy': 'frame-ancestors http://192.168.0.5:*' }, 'allowed'],
    [{ 'content-security-policy': 'frame-ancestors http://192.168.0.5' }, 'refused', 'frame-ancestors'],
    [{ 'content-security-policy': 'frame-ancestors http:' }, 'allowed'],
    [{ 'content-security-policy': 'frame-ancestors https:' }, 'refused', 'frame-ancestors'],
    // Without a scheme a source takes the site's (https), which this http origin is not.
    [{ 'content-security-policy': 'frame-ancestors 192.168.0.5:*' }, 'refused', 'frame-ancestors'],
  ])('%j is %s', async (headers, framing, reason) => {
    const { check } = checkerFor({ 'https://www.example.com/': headers });
    expect(await check('https://www.example.com/')).toEqual(reason ? { framing, reason } : { framing });
  });

  it.each([
    ['https://app.example.com', { 'x-frame-options': 'sameorigin' }, 'refused'],
    ['https://www.example.com', { 'x-frame-options': 'sameorigin' }, 'allowed'],
    ['https://app.example.com', { 'content-security-policy': 'frame-ancestors https://*.example.com' }, 'allowed'],
    ['https://example.com', { 'content-security-policy': 'frame-ancestors https://*.example.com' }, 'refused'],
  ])('shown on %s with %j is %s', async (origin, headers, framing) => {
    expect(await checkerFor({ 'https://www.example.com/': headers }).check('https://www.example.com/', origin)).toMatchObject({ framing });
  });

  it('is asked of the page that loads after redirects', async () => {
    const { check } = checkerFor({
      'https://video.example/': { location: 'https://www.video.example/' },
      'https://www.video.example/': { 'x-frame-options': 'SAMEORIGIN' },
    });
    expect(await check('https://video.example/')).toEqual({ framing: 'refused', reason: 'x-frame-options' });
  });

  it('is unknown for the server network, a site that is down, or a bad address', async () => {
    const { check, asked } = checkerFor({ 'https://redirects.example/': { location: 'http://127.0.0.1:8080/' } });
    const addresses = ['http://localhost:5173/', 'http://10.1.2.3/', 'file:///etc/passwd', 'not a url', 'https://redirects.example/', 'https://down.example/'];
    for (const address of addresses) expect(await check(address), address).toEqual({ framing: 'unknown' });
    expect(asked).toEqual(['https://redirects.example/', 'https://down.example/']);
  });

  it('is remembered for a minute', async () => {
    let time = 0;
    const { check, asked } = checkerFor({ 'https://a.example/': {} }, { now: () => time });
    for (const at of [0, 59_000, 61_000]) {
      time = at;
      await check('https://a.example/');
    }
    expect(asked).toHaveLength(2);
  });
});

it.each([
  [['93.184.216.34'], {}, '93.184.216.34'],
  [['93.184.216.34', '10.0.0.2'], {}, 'ESERVERNETWORK'],
  [['::1'], { all: true }, 'ESERVERNETWORK'],
  [[], {}, 'ESERVERNETWORK'],
])('connects to a name for %j with %j as %s', async (addresses, options, expected) => {
  const lookup = createPublicLookup((_host, _options, done) => done(null, addresses.map((address) => ({ address, family: 4 }))));
  expect(await new Promise((resolve) => lookup('site.example', options, (error, address) => resolve(error?.code ?? address)))).toBe(expected);
});
