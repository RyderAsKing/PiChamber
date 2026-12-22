import { isServerNetworkHost } from '../security/server-network-host.js';

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'];

export const isLoopbackHost = (hostname) => LOOPBACK_HOSTS.includes(hostname);

/**
 * The origin to preview for an address, or an error for one the proxy must
 * not reach. Only this machine's servers are allowed; with `allowExternal`,
 * only public ones, so the proxy never opens private addresses such as cloud
 * metadata. That check sees addresses, not what a public name resolves to.
 */
export const parsePreviewTarget = (address, { allowExternal }) => {
  if (!URL.canParse(address)) return { error: 'Invalid URL' };
  const url = new URL(address);
  if (!/^https?:$/.test(url.protocol)) return { error: 'Only http(s) URLs are supported' };
  if (allowExternal) {
    return isServerNetworkHost(url.hostname) ? { error: 'Refusing to proxy private or reserved addresses' } : { origin: url.origin };
  }
  if (!isLoopbackHost(url.hostname)) return { error: 'Only loopback hosts are supported' };
  // `localhost` may resolve to ::1 while the dev server listens on IPv4 alone.
  url.hostname = '127.0.0.1';
  return { origin: url.origin };
};
