import { expect, test } from 'vitest';

import { createPairingTransportResolvers } from './lan-addresses.js';

const LAN = 'http://192.168.1.20:2606';
const NO_TAILSCALE = { available: false, url: null, mode: 'private' };
const networkInterfaces = {
  lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
  eth0: [{ family: 'IPv6', internal: false, address: 'fe80::1' }, { family: 'IPv4', internal: false, address: '192.168.1.20' }],
  wlan0: [{ family: 4, internal: false, address: '192.168.1.20' }],
};

test.each([
  ['a server open to the network lists each address once', {}, [LAN], {}],
  ['a loopback-only server lists none', { bindHost: '127.0.0.1' }, [], {}],
  ['a container lists none, since they are its own', { advertiseInterfaces: false }, [], { inContainer: true }],
  ['a server without a port yet lists none', { getPort: () => null }, [], { local: null }],
  ['a live Tailscale address', { getTailscaleCandidate: () => ({ url: 'https://m.ts.net', mode: 'public' }) }, [LAN],
    { tailscale: { available: true, url: 'https://m.ts.net', mode: 'public' } }],
  ['a Tailscale lookup that fails', { getTailscaleCandidate: () => { throw new Error('boom'); } }, [LAN], {}],
])('%s', (_name, options, lan, extra) => {
  const resolvers = createPairingTransportResolvers({ getPort: () => 2606, bindHost: '0.0.0.0', networkInterfaces, ...options });
  expect(resolvers.getDirectCandidateUrls()).toEqual(lan);
  expect(resolvers.getPairingTransports()).toEqual({
    local: 'http://127.0.0.1:2606', lan: lan[0] ?? null, relayAvailable: false, tailscale: NO_TAILSCALE, ...extra,
  });
});
