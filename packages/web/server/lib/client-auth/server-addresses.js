import os from 'node:os';

import { isNetworkExposedBindHost } from '../security/bind-host.js';
import { httpOrigin, requestOrigin } from '../security/request-address.js';

const isLoopbackOrigin = (origin) => {
  const { hostname } = new URL(origin);
  return /^(127\.\d+\.\d+\.\d+|(.+\.)?localhost)$/.test(hostname) || ['0.0.0.0', '[::]', '[::1]', '[::ffff:7f00:1]'].includes(hostname);
};

/**
 * The address this request reached the server at, when other devices can use it
 * too: a reverse-proxy host or a LAN address. Not a loopback one: the desktop
 * shell and Tailscale's local leg arrive over loopback, and to a phone that
 * address means the phone.
 */
const reachableOrigin = (req) => {
  const origin = requestOrigin(req);
  return origin && !isLoopbackOrigin(origin) ? origin : null;
};

const direct = (url) => ({ type: url.startsWith('https://') ? 'tunnel' : 'lan', url, priority: 10 });

/** One direct candidate per URL, in the order given. */
const directCandidates = (urls) => [...new Set(urls.filter(Boolean))].map(direct);

/**
 * The addresses other devices can reach this server at, for pairing links. `publicUrl` is the configured public URL, or null.
 *
 * `advertiseInterfaces: false` (Docker) lists no interface addresses: inside a
 * container they are the container's own, which other devices cannot reach, and
 * the port is the unmapped one.
 */
export const createServerAddresses = ({
  getPort, bindHost, publicUrl, getTailscaleCandidate, advertiseInterfaces = true, networkInterfaces = os.networkInterfaces,
}) => {
  const lanUrls = () => {
    const port = getPort();
    if (!port || !advertiseInterfaces || !isNetworkExposedBindHost(bindHost)) return [];
    const addresses = Object.values(networkInterfaces()).flat()
      .filter(({ family, internal }) => family === 'IPv4' && !internal)
      .map(({ address }) => address);
    return [...new Set(addresses)].map((address) => `http://${address}:${port}`);
  };

  return {
    publicUrl,

    /**
     * Candidates for a new pairing link, in the order a device tries them: the
     * public URL, the address this request came in at (a UI opened through a
     * reverse proxy pairs through that proxy), then `serverUrl`, the LAN URL the
     * desktop UI passes because it reaches its own server over loopback. Only
     * when there is none of them, the request's loopback address.
     */
    forPairing(req, { serverUrl }) {
      const tailscale = getTailscaleCandidate();
      const known = [publicUrl, reachableOrigin(req), httpOrigin(serverUrl)].filter(Boolean);
      const urls = known.length > 0 ? known : [requestOrigin(req)];
      // The Tailscale URL is left to its own candidate, unless it is the only
      // one: clients older than that type drop it and would have no route.
      const others = urls.filter((url) => url !== tailscale?.url);
      return [...directCandidates(others.length > 0 ? others : urls), ...(tailscale ? [tailscale] : [])];
    },

    /** What the create-device dialog offers. */
    transports(req) {
      const port = getPort();
      const tailscale = getTailscaleCandidate();
      return {
        local: port ? `http://127.0.0.1:${port}` : null,
        lan: lanUrls()[0] ?? null,
        // Older clients take a missing answer for a yes, and offer a relay.
        relayAvailable: false,
        tailscale: { available: Boolean(tailscale), url: tailscale?.url ?? null, mode: tailscale?.mode ?? 'private' },
        // Tells the UI why `lan` is null in Docker, so it can point to
        // PICHAMBER_PUBLIC_URL instead of --lan.
        ...(advertiseInterfaces ? {} : { inContainer: true }),
        publicUrl,
        requestUrl: reachableOrigin(req),
      };
    },
  };
};
