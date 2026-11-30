import os from 'node:os';

import { isNetworkExposedBindHost } from '../security/bind-host.js';

const isIpv4Family = (family) => family === 'IPv4' || family === 4;

export const listLanIPv4Addresses = (networkInterfaces = os.networkInterfaces()) => {
  const addresses = [];
  for (const entries of Object.values(networkInterfaces || {})) {
    for (const entry of entries || []) {
      if (!isIpv4Family(entry.family) || entry.internal || typeof entry.address !== 'string') continue;
      if (entry.address === '0.0.0.0' || entry.address.startsWith('127.')) continue;
      if (!addresses.includes(entry.address)) addresses.push(entry.address);
    }
  }
  return addresses;
};

const formatHostForUrl = (host) => (host.includes(':') ? `[${host}]` : host);

// `advertiseInterfaces: false` (Docker) lists no interface addresses: inside a
// container they are the container's own, which other devices cannot reach,
// and the port is the unmapped one. The public URL or the address the browser
// used takes their place.
export const createPairingTransportResolvers = ({
  getPort,
  bindHost,
  networkInterfaces,
  getTailscaleCandidate = () => null,
  advertiseInterfaces = true,
} = {}) => {
  const localUrl = () => {
    const port = getPort();
    return Number.isInteger(port) && port > 0 ? `http://127.0.0.1:${port}` : null;
  };

  const lanUrls = () => {
    const port = getPort();
    if (!advertiseInterfaces) return [];
    if (!Number.isInteger(port) || port <= 0 || !isNetworkExposedBindHost(bindHost)) return [];
    return listLanIPv4Addresses(networkInterfaces).map((ip) => `http://${formatHostForUrl(ip)}:${port}`);
  };

  return {
    getPairingTransports: () => {
      let tailscale = { available: false, url: null, mode: 'private' };
      try {
        const candidate = getTailscaleCandidate();
        if (candidate && typeof candidate.url === 'string') {
          tailscale = { available: true, url: candidate.url, mode: candidate.mode || 'private' };
        }
      } catch {
        // A Tailscale status failure must not break the transports endpoint.
      }
      return {
        local: localUrl(),
        lan: lanUrls()[0] ?? null,
        relayAvailable: false,
        tailscale,
        // Tells the UI why `lan` is null in Docker, so it can point to
        // PICHAMBER_PUBLIC_URL instead of --lan.
        ...(advertiseInterfaces ? {} : { inContainer: true }),
      };
    },
    getDirectCandidateUrls: () => lanUrls(),
  };
};
