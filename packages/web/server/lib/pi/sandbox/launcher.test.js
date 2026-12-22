import { describe, expect, it } from 'vitest';

import { normalizeNetwork } from './launcher.js';

const INVALID = expect.objectContaining({ code: 'SANDBOX_INVALID_NETWORK' });
const proxy = (allowHosts, allowLocalPorts = []) => normalizeNetwork({ mode: 'proxy', allowHosts, allowLocalPorts });

describe('the network a sandbox may use', () => {
  it('is a sorted list of public host names and local ports, each once', () => {
    const longest = `${'a'.repeat(63)}.com`;
    expect(proxy(['  GitHub.com ', 'github.com', '*.githubusercontent.com', 'repo.maven.apache.org', longest], [11434, 8080, 8080])).toEqual({
      mode: 'proxy',
      allowHosts: ['*.githubusercontent.com', longest, 'github.com', 'repo.maven.apache.org'],
      allowLocalPorts: [8080, 11434],
    });
    expect(normalizeNetwork({ mode: 'none' })).toEqual({ mode: 'none' });
  });

  // The server's own API is on this machine, so nothing may name it.
  it.each([
    'localhost', 'LocalHost', 'com', 'myserver', 'foo.localhost', '*.localhost', 'printer.local',
    '127.0.0.1', '10.0.0.5', '1.2.3.4', 'example.123', '1.2.3.0x4', '0x7f.0.0.1',
    '*.com', '*.', '', 'https://x', 'a..b', '-bad.com', 'bad-.com', 'under_score.com', 3,
    `${'a'.repeat(64)}.com`, Array(5).fill('a'.repeat(50)).join('.'),
  ])('never holds the host %j', (host) => {
    expect(() => proxy([host])).toThrow(INVALID);
  });

  it('is refused with a port that is none, or in an unknown mode', () => {
    for (const port of [0, 65_536, 1.5, '80']) expect(() => proxy([], [port])).toThrow(INVALID);
    expect(() => normalizeNetwork({})).toThrow(INVALID);
  });
});
